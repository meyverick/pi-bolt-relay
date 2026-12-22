//! End-to-end tests driving the real sidecar binary over NDJSON.
//! Unix-only (POSIX containment); Windows behavior is compile-checked from
//! the cross target and verified natively on a Windows host separately.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

static COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn unique_temp(tag: &str) -> std::path::PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir =
        std::env::temp_dir().join(format!("pbr-sidecar-test-{}-{tag}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

pub fn write_fixture(tag: &str, body: &str) -> std::path::PathBuf {
    let dir = unique_temp(tag);
    let path = dir.join("fixture.sh");
    std::fs::write(&path, body).expect("write fixture");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    path
}

pub struct Sidecar {
    pub child: Child,
    pub stdin: Option<ChildStdin>,
    pub lines: Receiver<String>,
    next_id: u64,
    pub events: Vec<serde_json::Value>,
}

impl Sidecar {
    pub fn spawn() -> Self {
        Self::spawn_with_env(&[])
    }

    pub fn spawn_with_env(extra_env: &[(&str, &str)]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_pi-bolt-relay-supervisor"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .envs(extra_env.iter().copied())
            .spawn()
            .expect("spawn sidecar");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = channel::<String>();
        let _thread = std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => return,
                    Ok(_) => {
                        if tx
                            .send(line.trim_end_matches(['\n', '\r']).to_string())
                            .is_err()
                        {
                            return;
                        }
                    }
                }
            }
        });
        Self {
            child,
            stdin: Some(stdin),
            lines: rx,
            next_id: 1,
            events: Vec::new(),
        }
    }

    /// Send a request object (without id/op envelope handled by caller via
    /// `request`); returns the full response value.
    pub fn request_raw(&mut self, mut obj: serde_json::Value) -> serde_json::Value {
        let id = self.next_id;
        self.next_id += 1;
        obj.as_object_mut()
            .expect("obj")
            .insert("id".to_string(), serde_json::json!(id));
        obj.as_object_mut()
            .expect("obj")
            .insert("v".to_string(), serde_json::json!(1));
        self.send_line(&obj.to_string());
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .expect("response timeout");
            if remaining.is_zero() {
                panic!(
                    "timeout waiting for response id={id}; events so far: {:?}",
                    self.events.len()
                );
            }
            match self.lines.recv_timeout(remaining) {
                Ok(line) => {
                    let value: serde_json::Value =
                        serde_json::from_str(&line).expect("sidecar emitted valid JSON");
                    if value.get("event").is_some() {
                        self.events.push(value);
                        continue;
                    }
                    if value.get("id").and_then(|v| v.as_u64()) == Some(id) {
                        return value;
                    }
                }
                Err(_) => panic!("sidecar stdout closed while awaiting id={id}"),
            }
        }
    }

    pub fn request(
        &mut self,
        op: &str,
        extra: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        let mut obj = serde_json::json!({ "op": op });
        if let serde_json::Value::Object(map) = extra {
            for (k, v) in map {
                obj.as_object_mut().expect("obj").insert(k, v);
            }
        }
        let response = self.request_raw(obj);
        if response.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            Ok(response
                .get("result")
                .cloned()
                .unwrap_or(serde_json::Value::Null))
        } else {
            Err(response
                .get("error")
                .cloned()
                .unwrap_or(serde_json::Value::Null))
        }
    }

    pub fn send_line(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin.write_all(line.as_bytes()).expect("write line");
        stdin.write_all(b"\n").expect("write newline");
        stdin.flush().expect("flush");
    }

    pub fn wait_event<F: Fn(&serde_json::Value) -> bool>(
        &mut self,
        pred: F,
        timeout: Duration,
    ) -> serde_json::Value {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(found) = self.events.iter().find(|e| pred(e)) {
                return found.clone();
            }
            if Instant::now() >= deadline {
                panic!("timeout waiting for event; buffered: {:?}", self.events);
            }
            match self.lines.recv_timeout(Duration::from_millis(200)) {
                Ok(line) => {
                    let value: serde_json::Value =
                        serde_json::from_str(&line).expect("valid event JSON");
                    if value.get("event").is_some() {
                        self.events.push(value);
                    }
                }
                Err(_) => continue,
            }
        }
    }

    pub fn drain_events(&mut self, settle: Duration) {
        let deadline = Instant::now() + settle;
        while Instant::now() < deadline {
            if let Ok(line) = self.lines.recv_timeout(Duration::from_millis(100))
                && let Ok(value) = serde_json::from_str::<serde_json::Value>(&line)
                && value.get("event").is_some()
            {
                self.events.push(value);
            }
        }
    }

    pub fn launch(
        &mut self,
        extra: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        self.request("launch", extra)
    }

    pub fn wait_exited(&mut self, job_id: &str) -> serde_json::Value {
        self.wait_event(
            |e| {
                e.get("event").and_then(|v| v.as_str()) == Some("exited")
                    && e.get("job_id").and_then(|v| v.as_str()) == Some(job_id)
            },
            Duration::from_secs(15),
        )
    }

    pub fn shutdown_wait(&mut self) {
        let _ = self.request("shutdown", serde_json::json!({}));
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25))
                }
                _ => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    return;
                }
            }
        }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
