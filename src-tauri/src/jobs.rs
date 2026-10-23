use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const PROGRESS_PREFIX: &str = "YARD_PROGRESS:";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    pub id: String,
    pub status: String,
    pub progress: Value,
    pub result: Option<Value>,
    pub error: Option<String>,
    pub log_tail: String,
    pub started_at_ms: u128,
    pub finished_at_ms: Option<u128>,
}

struct JobRecord {
    state: Mutex<JobSnapshot>,
    child: Mutex<Option<Child>>,
    cancelled: AtomicBool,
}

pub struct JobManager {
    adapter: PathBuf,
    sequence: AtomicU64,
    jobs: Mutex<HashMap<String, Arc<JobRecord>>>,
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn python_command() -> Command {
    if let Some(path) = std::env::var_os("YARD_PYTHON") {
        return Command::new(path);
    }
    for path in [
        "/usr/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
    ] {
        if Path::new(path).is_file() {
            return Command::new(path);
        }
    }
    Command::new("python3")
}

fn adapter_command_mode(adapter: &Path, mode: &str) -> Command {
    let mut command = if adapter.extension().and_then(|value| value.to_str()) == Some("py") {
        let mut python = python_command();
        python.arg(adapter);
        python
    } else {
        Command::new(adapter)
    };
    command.arg(mode);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
}

fn adapter_command(adapter: &Path) -> Command {
    adapter_command_mode(adapter, "rpc")
}

struct AdapterProcess {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Drop for AdapterProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct AdapterClientInner {
    adapter: PathBuf,
    process: Mutex<Option<AdapterProcess>>,
}

#[derive(Clone)]
pub struct AdapterClient {
    inner: Arc<AdapterClientInner>,
}

impl AdapterClient {
    pub fn new(adapter: PathBuf) -> Self {
        // Spawn immediately so the frozen adapter can unpack while the WebView
        // starts. Requests stay serialized over one line-delimited JSON pipe.
        let process = start_adapter_service(&adapter).ok();
        Self {
            inner: Arc::new(AdapterClientInner {
                adapter,
                process: Mutex::new(process),
            }),
        }
    }

    pub fn call(&self, request: Value) -> Result<Value, String> {
        let mut process = self.inner.process.lock().unwrap();
        for attempt in 0..2 {
            if process.is_none() {
                *process = Some(start_adapter_service(&self.inner.adapter)?);
            }
            let result = exchange(process.as_mut().unwrap(), &request);
            match result {
                Ok(value) => return value,
                Err(error) if attempt == 0 => {
                    process.take();
                    eprintln!("Yard adapter service restarted after IPC error: {error}");
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!()
    }
}

fn start_adapter_service(adapter: &Path) -> Result<AdapterProcess, String> {
    let mut child = adapter_command_mode(adapter, "serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Cannot start Yard adapter service: {error}"))?;
    let input = child.stdin.take().ok_or("Missing adapter service stdin")?;
    let output = child
        .stdout
        .take()
        .ok_or("Missing adapter service stdout")?;
    Ok(AdapterProcess {
        child,
        input,
        output: BufReader::new(output),
    })
}

fn exchange(
    process: &mut AdapterProcess,
    request: &Value,
) -> Result<Result<Value, String>, String> {
    serde_json::to_writer(&mut process.input, request).map_err(|error| error.to_string())?;
    process
        .input
        .write_all(b"\n")
        .and_then(|_| process.input.flush())
        .map_err(|error| error.to_string())?;
    let mut output = String::new();
    let bytes = process
        .output
        .read_line(&mut output)
        .map_err(|error| error.to_string())?;
    if bytes == 0 {
        return Err("Yard adapter service exited unexpectedly".into());
    }
    let value: Value = serde_json::from_str(&output)
        .map_err(|error| format!("Adapter service output error: {error}"))?;
    if let Some(error) = value.get("error") {
        return Ok(Err(error.as_str().unwrap_or("Adapter failure").to_owned()));
    }
    Ok(Ok(value["result"].clone()))
}

fn append_log(record: &JobRecord, line: &str) {
    let mut state = record.state.lock().unwrap();
    state.log_tail.push_str(line);
    state.log_tail.push('\n');
    if state.log_tail.len() > 16 * 1024 {
        let split = state.log_tail.len() - 16 * 1024;
        state.log_tail = state.log_tail[split..].to_owned();
    }
}

impl JobManager {
    pub fn new(adapter: PathBuf) -> Self {
        Self {
            adapter,
            sequence: AtomicU64::new(1),
            jobs: Mutex::new(HashMap::new()),
        }
    }

    pub fn start(&self, request: Value) -> Result<String, String> {
        let id = format!(
            "yard-{}-{}",
            now_ms(),
            self.sequence.fetch_add(1, Ordering::Relaxed)
        );
        let record = Arc::new(JobRecord {
            state: Mutex::new(JobSnapshot {
                id: id.clone(),
                status: "starting".into(),
                progress: json!({"stage":"starting","percent":0,"message":"启动后台任务"}),
                result: None,
                error: None,
                log_tail: String::new(),
                started_at_ms: now_ms(),
                finished_at_ms: None,
            }),
            child: Mutex::new(None),
            cancelled: AtomicBool::new(false),
        });
        {
            let mut jobs = self.jobs.lock().unwrap();
            if jobs.len() >= 100 {
                jobs.retain(|_, job| {
                    matches!(
                        job.state.lock().unwrap().status.as_str(),
                        "starting" | "running" | "cancelling"
                    )
                });
            }
            jobs.insert(id.clone(), record.clone());
        }
        let adapter = self.adapter.clone();
        thread::spawn(move || run_job(adapter, request, record));
        Ok(id)
    }

    pub fn status(&self, id: &str) -> Result<JobSnapshot, String> {
        let record = self
            .jobs
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Unknown job: {id}"))?;
        let snapshot = record.state.lock().unwrap().clone();
        Ok(snapshot)
    }

    pub fn cancel(&self, id: &str) -> Result<JobSnapshot, String> {
        let record = self
            .jobs
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Unknown job: {id}"))?;
        record.cancelled.store(true, Ordering::Release);
        {
            let mut state = record.state.lock().unwrap();
            if matches!(state.status.as_str(), "starting" | "running") {
                state.status = "cancelling".into();
                state.progress = json!({"stage":"cancelling","percent":state.progress["percent"],"message":"正在停止 Verilator 进程组"});
            }
        }
        if let Some(child) = record.child.lock().unwrap().as_mut() {
            terminate_child(child);
        }
        self.status(id)
    }
}

fn run_job(adapter: PathBuf, request: Value, record: Arc<JobRecord>) {
    let mut command = adapter_command(&adapter);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            finish(
                &record,
                "failed",
                None,
                Some(format!("Cannot start Python adapter: {error}")),
            );
            return;
        }
    };
    if let Some(mut input) = child.stdin.take() {
        if let Err(error) = input.write_all(request.to_string().as_bytes()) {
            let _ = child.kill();
            finish(&record, "failed", None, Some(error.to_string()));
            return;
        }
    }
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    *record.child.lock().unwrap() = Some(child);
    record.state.lock().unwrap().status = "running".into();
    if record.cancelled.load(Ordering::Acquire) {
        if let Some(child) = record.child.lock().unwrap().as_mut() {
            terminate_child(child);
        }
    }

    let out_thread = thread::spawn(move || {
        let mut output = String::new();
        let _ = BufReader::new(stdout).read_to_string(&mut output);
        output
    });
    let error_record = record.clone();
    let err_thread = thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if let Some(encoded) = line.strip_prefix(PROGRESS_PREFIX) {
                match serde_json::from_str(encoded) {
                    Ok(progress) => error_record.state.lock().unwrap().progress = progress,
                    Err(_) => append_log(&error_record, &line),
                }
            } else {
                append_log(&error_record, &line);
            }
        }
    });
    let exit = loop {
        let status = record
            .child
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|child| child.try_wait().ok())
            .flatten();
        if let Some(status) = status {
            break status;
        }
        thread::sleep(Duration::from_millis(50));
    };
    record.child.lock().unwrap().take();
    let output = out_thread.join().unwrap_or_default();
    let _ = err_thread.join();
    if record.cancelled.load(Ordering::Acquire) {
        finish(&record, "cancelled", None, None);
        return;
    }
    let parsed: Value = match serde_json::from_str(&output) {
        Ok(value) => value,
        Err(error) => {
            finish(
                &record,
                "failed",
                None,
                Some(format!(
                    "Adapter output error: {error}; {}",
                    record.state.lock().unwrap().log_tail
                )),
            );
            return;
        }
    };
    if let Some(error) = parsed.get("error") {
        finish(
            &record,
            "failed",
            None,
            Some(error.as_str().unwrap_or("Adapter failure").to_owned()),
        );
    } else if !exit.success() {
        finish(
            &record,
            "failed",
            None,
            Some(format!("Adapter exited: {exit}")),
        );
    } else {
        finish(&record, "completed", parsed.get("result").cloned(), None);
    }
}

fn terminate_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(-(child.id() as i32), libc::SIGTERM) };
        if result != 0 {
            let _ = child.kill();
        }
    }
    #[cfg(not(unix))]
    let _ = child.kill();
}

fn finish(record: &JobRecord, status: &str, result: Option<Value>, error: Option<String>) {
    let mut state = record.state.lock().unwrap();
    state.status = status.into();
    state.result = result;
    state.error = error;
    state.finished_at_ms = Some(now_ms());
    if status == "cancelled" {
        state.progress =
            json!({"stage":"cancelled","percent":state.progress["percent"],"message":"任务已取消"});
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    static TEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

    fn adapter(source: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "yard-job-test-{}-{}-{}.py",
            std::process::id(),
            now_ms(),
            TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&path, source).unwrap();
        path
    }

    fn wait_terminal(manager: &JobManager, id: &str) -> JobSnapshot {
        for _ in 0..100 {
            let state = manager.status(id).unwrap();
            if matches!(state.status.as_str(), "completed" | "failed" | "cancelled") {
                return state;
            }
            thread::sleep(Duration::from_millis(50));
        }
        panic!("job did not finish")
    }

    #[test]
    fn reports_progress_and_result() {
        let path = adapter(
            "import sys,json\nsys.stderr.write('YARD_PROGRESS:{\"stage\":\"work\",\"percent\":60,\"message\":\"working\"}\\n');sys.stderr.flush()\nprint(json.dumps({'result':{'ok':True}}))\n",
        );
        let manager = JobManager::new(path.clone());
        let id = manager.start(json!({"action":"test"})).unwrap();
        let state = wait_terminal(&manager, &id);
        assert_eq!(state.status, "completed");
        assert_eq!(state.result.unwrap()["ok"], true);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn cancellation_terminates_process_group() {
        let path = adapter(
            "import sys,time\nsys.stderr.write('YARD_PROGRESS:{\"stage\":\"work\",\"percent\":20,\"message\":\"working\"}\\n');sys.stderr.flush()\ntime.sleep(30)\n",
        );
        let manager = JobManager::new(path.clone());
        let id = manager.start(json!({"action":"test"})).unwrap();
        for _ in 0..50 {
            if manager.status(&id).unwrap().progress["stage"] == "work" {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        manager.cancel(&id).unwrap();
        let state = wait_terminal(&manager, &id);
        assert_eq!(state.status, "cancelled");
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn persistent_adapter_reuses_one_process() {
        let path = adapter(
            "import json,os,sys\nfor line in sys.stdin:\n request=json.loads(line)\n print(json.dumps({'result':{'pid':os.getpid(),'value':request['value']}}),flush=True)\n",
        );
        let client = AdapterClient::new(path.clone());
        let first = client.call(json!({"value": 1})).unwrap();
        let second = client.call(json!({"value": 2})).unwrap();
        assert_eq!(first["pid"], second["pid"]);
        assert_eq!(first["value"], 1);
        assert_eq!(second["value"], 2);
        drop(client);
        fs::remove_file(path).unwrap();
    }
}
