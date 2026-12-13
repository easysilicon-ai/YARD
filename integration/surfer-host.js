import init, {
  WebHandle,
  inject_message,
  yard_snapshot,
  yard_command,
  yard_values,
  get_state,
} from "./surfer.js";
const send = (data) =>
  parent.postMessage(
    { yard: 1, ...data },
    location.origin === "null" ? "*" : location.origin,
  );
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const hideSidePanel = () =>
  inject_message(JSON.stringify({ SetSidePanelVisible: false }));
let polling = false,
  loading = false;
window.yardHealth = {
  visibility: document.visibilityState,
  raf: 0,
  resizes: 0,
};
const health = window.yardHealth;
health.errors = [];
window.addEventListener("error", (e) => health.errors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) =>
  health.errors.push(String(e.reason)),
);

new ResizeObserver(() => health.resizes++).observe(
  document.getElementById("canvas"),
);
requestAnimationFrame(() => health.raf++);

try {
  const wasm = await init();
  const handle = new WebHandle();
  await handle.start(document.getElementById("canvas"));
  hideSidePanel();
  setInterval(() => {
    handle.yard_pump_hidden();
    health.runner = handle.yard_health();
  }, 120);
  document.getElementById("message").remove();
  const get = async (variables) => {
    const raw = await yard_snapshot(variables);
    return raw
      ? { ...JSON.parse(raw), wasmMemoryBytes: wasm.memory.buffer.byteLength }
      : null;
  };
  let commandChain = Promise.resolve();
  window.addEventListener("message", (event) => {
    if (
      event.source !== parent ||
      event.origin !== location.origin ||
      event.data?.yard !== 1
    )
      return;
    const { id, action, ...args } = event.data;
    commandChain = commandChain.then(async () => {
      try {
        let value = null;
        if (action === "load") {
          loading = true;
          health.url = args.url;
          hideSidePanel();
          // A different URL marks each load, so an old frame cannot satisfy readiness.
          const url = new URL(args.url, location.href);
          url.searchParams.set("yardReload", String(Date.now()));
          inject_message(
            JSON.stringify({ LoadWaveformFileFromUrl: [url.href, "Clear"] }),
          );
          const start = performance.now();
          while (performance.now() - start < 55000) {
            await delay(80);
            const state = await get(false);
            if (
              state?.loaded &&
              JSON.stringify(state.source).includes(url.href)
            ) {
              value = await get(true);
              break;
            }
          }
          if (!value) throw Error("Waveform did not finish loading within 55s");
          loading = false;
        } else if (action === "appearance") {
          if (args.theme !== undefined)
            inject_message(JSON.stringify({ SelectTheme: args.theme }));
          if (typeof args.showMenu === "boolean")
            inject_message(JSON.stringify({ SetMenuVisible: args.showMenu }));
          if (typeof args.showToolbar === "boolean")
            inject_message(
              JSON.stringify({ SetToolbarVisible: args.showToolbar }),
            );
          if (typeof args.showOverview === "boolean")
            inject_message(
              JSON.stringify({ SetOverviewVisible: args.showOverview }),
            );
          if (typeof args.showStatusbar === "boolean")
            inject_message(
              JSON.stringify({ SetStatusbarVisible: args.showStatusbar }),
            );
          value = { ok: true };
        } else if (action === "state") value = await get_state();
        else if (action === "restore") {
          inject_message(
            JSON.stringify({
              LoadStateFromData: Array.from(
                new TextEncoder().encode(args.state),
              ),
            }),
          );
          await delay(200);
          hideSidePanel();
        } else if (action === "snapshot")
          value = await get(args.variables ?? false);
        else if (action === "values")
          value = JSON.parse(await yard_values(JSON.stringify(args)));
        else {
          await yard_command(JSON.stringify({ action, ...args }));
          value = await get(false);
        }
        send({ type: "response", id, value });
      } catch (error) {
        loading = false;
        send({ type: "response", id, error: String(error) });
      }
    });
  });
  setInterval(async () => {
    if (polling || loading) return;
    polling = true;
    try {
      const value = await get(false);
      if (value) send({ type: "snapshot", value });
    } finally {
      polling = false;
    }
  }, 120);
  // The test harness reads the same frame-queued state that the host consumes.
  window.yardSurfer = { snapshot: get };
  send({ type: "ready" });
} catch (error) {
  document.getElementById("message").textContent = String(error);
  send({ type: "fatal", error: String(error) });
}
