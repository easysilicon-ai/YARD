import { createServer } from "vite";
import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const jobs = new Map();
let jobSequence = 0;
const allowedOrigin = (req) =>
  !req.headers.origin ||
  req.headers.origin === "http://127.0.0.1:1420" ||
  req.headers.origin === "http://localhost:1420";
async function requestBody(req) {
  let input = "";
  for await (const chunk of req) {
    input += chunk;
    if (input.length > 64 * 1024 * 1024) throw Error("Request too large");
  }
  return input;
}
function publicJob(job) {
  const { child: _child, output: _output, ...result } = job;
  return result;
}
function startJob(input) {
  const id = `yard-${Date.now()}-${++jobSequence}`;
  const job = {
    id,
    status: "starting",
    progress: { stage: "starting", percent: 0, message: "启动后台任务" },
    result: null,
    error: null,
    logTail: "",
    startedAtMs: Date.now(),
    finishedAtMs: null,
    output: "",
    child: null,
  };
  const child = spawn("python3", [resolve(root, "scripts/yard.py"), "rpc"], {
    cwd: root,
    detached: process.platform !== "win32",
  });
  job.child = child;
  job.status = "running";
  jobs.set(id, job);
  child.stdout.on("data", (chunk) => (job.output += chunk));
  let pendingError = "";
  child.stderr.on("data", (chunk) => {
    pendingError += chunk;
    const lines = pendingError.split("\n");
    pendingError = lines.pop();
    for (const line of lines) {
      if (line.startsWith("YARD_PROGRESS:")) {
        try {
          job.progress = JSON.parse(line.slice("YARD_PROGRESS:".length));
          continue;
        } catch {}
      }
      job.logTail = (job.logTail + line + "\n").slice(-16 * 1024);
    }
  });
  child.on("error", (error) => {
    job.status = "failed";
    job.error = error.message;
    job.finishedAtMs = Date.now();
  });
  child.on("close", (code, signal) => {
    if (pendingError)
      job.logTail = (job.logTail + pendingError).slice(-16 * 1024);
    job.child = null;
    job.finishedAtMs = Date.now();
    if (job.status === "cancelling") {
      job.status = "cancelled";
      job.progress = {
        ...job.progress,
        stage: "cancelled",
        message: "任务已取消",
      };
      return;
    }
    try {
      const value = JSON.parse(job.output);
      if (value.error) throw Error(value.error);
      if (code !== 0) throw Error(`Adapter exited ${code ?? signal}`);
      job.result = value.result;
      job.status = "completed";
    } catch (error) {
      job.status = "failed";
      job.error = `${error.message}${job.logTail ? `\n${job.logTail}` : ""}`;
    }
  });
  child.stdin.end(input);
  return publicJob(job);
}
function cancelJob(job) {
  if (!job || !["starting", "running"].includes(job.status)) return;
  job.status = "cancelling";
  job.progress = {
    ...job.progress,
    stage: "cancelling",
    message: "正在停止 Verilator 进程组",
  };
  if (process.platform === "win32") job.child.kill();
  else {
    try {
      process.kill(-job.child.pid, "SIGTERM");
    } catch {
      job.child.kill("SIGTERM");
    }
  }
}
// One long-lived adapter answers interactive queries (the desktop host does
// the same). Spawning Python per request cost ~40 ms before any SQLite work.
class AdapterService {
  child = null;
  buffer = "";
  waiting = [];
  start() {
    const child = spawn(
      "python3",
      [resolve(root, "scripts/yard.py"), "serve"],
      { cwd: root, stdio: ["pipe", "pipe", "inherit"] },
    );
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        this.waiting.shift()?.resolve(line);
      }
    });
    child.on("exit", () => {
      if (this.child === child) this.child = null;
      for (const pending of this.waiting.splice(0))
        pending.reject(Error("Yard adapter exited"));
    });
  }
  call(input) {
    if (!this.child) this.start();
    const line = JSON.stringify(JSON.parse(input)) + "\n";
    return new Promise((resolveCall, reject) => {
      this.waiting.push({ resolve: resolveCall, reject });
      this.child.stdin.write(line);
    });
  }
  stop() {
    this.child?.kill("SIGTERM");
  }
}
const adapter = new AdapterService();
const server = await createServer({
  root,
  optimizeDeps: { entries: ["index.html"] },
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    proxy: {
      "/surver": {
        target: "http://127.0.0.1:8911",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/surver/, ""),
      },
    },
  },
  plugins: [
    {
      name: "yard-local-api",
      configureServer(server) {
        server.middlewares.use("/api/job/start", async (req, res) => {
          try {
            if (req.method !== "POST" || !allowedOrigin(req))
              throw Error("Forbidden");
            const job = startJob(await requestBody(req));
            res
              .writeHead(202, { "Content-Type": "application/json" })
              .end(JSON.stringify(job));
          } catch (error) {
            res
              .writeHead(error.message === "Forbidden" ? 403 : 400)
              .end(JSON.stringify({ error: error.message }));
          }
        });
        server.middlewares.use("/api/job/status", (req, res) => {
          const id = new URL(req.url, "http://local").searchParams.get("id");
          const job = jobs.get(id);
          if (!allowedOrigin(req) || !job)
            return res.writeHead(!job ? 404 : 403).end();
          res
            .writeHead(200, {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            })
            .end(JSON.stringify(publicJob(job)));
        });
        server.middlewares.use("/api/job/cancel", (req, res) => {
          const id = new URL(req.url, "http://local").searchParams.get("id");
          const job = jobs.get(id);
          if (req.method !== "POST" || !allowedOrigin(req) || !job)
            return res.writeHead(!job ? 404 : 403).end();
          cancelJob(job);
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify(publicJob(job)));
        });
        server.middlewares.use("/api/rpc", async (req, res) => {
          if (req.method !== "POST" || !allowedOrigin(req)) {
            res.writeHead(403).end();
            return;
          }
          let input;
          try {
            input = await requestBody(req);
          } catch {
            res.writeHead(413).end();
            return;
          }
          let output;
          try {
            output = await adapter.call(input);
          } catch (error) {
            output = JSON.stringify({ error: error.message });
          }
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(output);
        });
        server.middlewares.use("/api/wave", (req, res) => {
          try {
            const path = new URL(req.url, "http://local").searchParams.get(
              "path",
            );
            if (!path || !/\.(fst|vcd|ghw)$/i.test(path))
              throw Error("Unsupported wave file");
            const stat = statSync(path);
            res.writeHead(200, {
              "Content-Length": stat.size,
              "Content-Type": "application/octet-stream",
              "Cache-Control": "no-store",
            });
            createReadStream(path).pipe(res);
          } catch (e) {
            res.writeHead(404).end(String(e));
          }
        });
      },
    },
  ],
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    for (const job of jobs.values()) cancelJob(job);
    adapter.stop();
    process.exit(0);
  });
}
await server.listen();
server.printUrls();
