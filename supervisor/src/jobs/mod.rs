//! Coordinator thread: owns every job's state machine, serialized input
//! dispatch, storage, screen, watches, and timers. All other threads
//! (stdin reader, stdout writer, per-job pipe readers/waiter/input writer,
//! probe workers) communicate with it over `std::sync::mpsc` channels.

mod engine;
mod ops;
mod search;
mod watch_ops;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::os::path::{Resolution, real_stat, resolution_environment, resolve_executable};
use crate::os::{
    ChildControl, LaunchMode, LaunchSpec, OsMsg, containment_kind, containment_note, spawn,
};
use crate::protocol::{
    ACTIVE_JOBS_PER_SESSION, ApiError, ApiResult, DEFAULT_READ_BYTES, DEFAULT_STOP_GRACE_MS,
    EVENT_EXCERPT_BYTES, INPUT_QUEUE_PER_JOB, MAX_ARGUMENT_CHARS, MAX_ARGUMENTS, MAX_COMMAND_CHARS,
    MAX_CONTEXT_LINES, MAX_GAPS_REPORTED, MAX_INPUT_CHARS, MAX_KEYS, MAX_LABEL_CHARS,
    MAX_OUTPUT_LINES, MAX_PATH_CHARS, MAX_QUERY_CHARS, MAX_READ_BYTES, MAX_SEARCH_LIMIT,
    MAX_TIMER_MS, PROTOCOL_VERSION, QuotaConfig, RETAINED_JOBS_PER_SESSION, SCREEN_MAX_COLS,
    SCREEN_MAX_ROWS, WATCHES_PER_JOB, WATCHES_PER_SESSION, base64_encode, check_no_nul, check_text,
    excerpt_of, sanitize_environment, truncate_bytes, validate_env,
};
use crate::screen::{ScreenEmulator, Vt100Screen, encode_terminal_key};
use crate::storage::{JobStorage, StreamId, spill_root};
use crate::watches::{
    FileChange, OutputMatcher, ProbeOutcome, PromptDetector, WatchDefRaw, WatchState,
    compile_pattern, stat_file, validate_watch_def,
};

pub enum Msg {
    Line(String),
    OversizedLine,
    Eof,
    Os {
        job_id: String,
        msg: OsMsg,
    },
    WriterAck {
        job_id: String,
    },
    ProbeDone {
        job_id: String,
        watch_id: String,
        run_id: u64,
        outcome: ProbeOutcome,
    },
}

pub enum WriteCmd {
    Bytes(Vec<u8>),
    Eof,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopReason {
    Requested,
    Timeout,
    HubShutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CleanupStage {
    Unchecked,
    TermSent,
    KillSent,
}

struct Job {
    job_id: String,
    mode: LaunchMode,
    label: Option<String>,
    notify_mode: String,
    timeout_ms: Option<u64>,
    timeout_at: Option<Instant>,
    started_at_ms: u64,
    pid: Option<u32>,
    storage: JobStorage,
    screen: Option<Box<dyn ScreenEmulator>>,
    revision: u64,
    control: Option<Box<dyn ChildControl>>,
    writer_tx: Option<Sender<WriteCmd>>,
    queued_input: usize,
    stdin_closed: bool,
    physical_exit: Option<crate::os::ExitStatus>,
    exited_at: Option<Instant>,
    readers_total: usize,
    readers_done: HashSet<StreamId>,
    stop_reason: Option<StopReason>,
    stop_deadline: Option<Instant>,
    stop_killed: bool,
    cleanup_stage: CleanupStage,
    cleanup_deadline: Option<Instant>,
    outcome: Option<serde_json::Value>,
    cleanup: Option<serde_json::Value>,
    ended_at_ms: Option<u64>,
    duration_ms: Option<u64>,
    watches: Vec<WatchState>,
    prompt: PromptDetector,
    last_output_at: Instant,
    disposing: bool,
    leader_exit_notified: bool,
}

impl Job {
    fn is_exited(&self) -> bool {
        self.outcome.is_some()
    }
    fn is_running(&self) -> bool {
        self.physical_exit.is_none()
    }
    fn state_name(&self) -> &'static str {
        if self.is_exited() {
            "exited"
        } else if self.stop_reason.is_some() || self.physical_exit.is_some() {
            "stopping"
        } else {
            "running"
        }
    }
    fn adaptive(&self) -> bool {
        self.notify_mode == "adaptive"
    }
}

pub struct Coordinator {
    jobs: HashMap<String, Job>,
    order: Vec<String>,
    out_tx: Sender<String>,
    msg_tx: Sender<Msg>,
    spill_root: Option<PathBuf>,
    quotas: QuotaConfig,
    next_job: u64,
    next_watch: u64,
    event_seq: u64,
    parent_env: HashMap<String, String>,
    windows: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn respond_ok(out_tx: &Sender<String>, id: u64, result: serde_json::Value) {
    let line = serde_json::json!({ "id": id, "ok": true, "result": result }).to_string();
    let _ = out_tx.send(line);
}

fn respond_err(out_tx: &Sender<String>, id: u64, err: &ApiError) {
    let line = serde_json::json!({ "id": id, "ok": false, "error": err.to_json() }).to_string();
    let _ = out_tx.send(line);
}

impl Coordinator {
    pub fn new(out_tx: Sender<String>, msg_tx: Sender<Msg>) -> Self {
        let parent_env: HashMap<String, String> = std::env::vars().collect();
        Self {
            jobs: HashMap::new(),
            order: Vec::new(),
            out_tx,
            msg_tx,
            spill_root: spill_root(),
            quotas: QuotaConfig::from_env(),
            next_job: 1,
            next_watch: 1,
            event_seq: 1,
            parent_env,
            windows: cfg!(windows),
        }
    }

    fn emit(&mut self, job_id: &str, event: &str, mut extra: serde_json::Value) {
        let seq = self.event_seq;
        self.event_seq += 1;
        let mut obj = serde_json::json!({
            "v": PROTOCOL_VERSION,
            "event": event,
            "job_id": job_id,
            "seq": seq,
            "at_ms": now_ms(),
        });
        if let serde_json::Value::Object(map) = &mut extra {
            for (k, v) in std::mem::take(map).into_iter() {
                obj.as_object_mut().expect("object").insert(k, v);
            }
        } else if !extra.is_null() {
            obj.as_object_mut()
                .expect("object")
                .insert("detail".to_string(), extra);
        }
        let _ = self.out_tx.send(obj.to_string());
    }

    fn session_retained(&self) -> u64 {
        self.jobs.values().map(|j| j.storage.retained_total()).sum()
    }

    fn session_watches(&self) -> usize {
        self.jobs.values().map(|j| j.watches.len()).sum()
    }

    fn active_jobs(&self) -> usize {
        self.jobs.values().filter(|j| j.is_running()).count()
    }

    pub fn run(&mut self, rx: Receiver<Msg>) {
        loop {
            let msg = if self.jobs.is_empty() {
                rx.recv().ok()
            } else {
                match rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(m) => Some(m),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        self.tick(&rx);
                        continue;
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => None,
                }
            };
            let Some(msg) = msg else { break };
            match msg {
                Msg::Eof => break,
                Msg::Line(line) => {
                    if self.handle_line(&line, &rx) {
                        break;
                    }
                }
                Msg::OversizedLine => {
                    let err =
                        ApiError::validation("malformed_request", "request line exceeds 4 MiB");
                    respond_err(&self.out_tx, 0, &err);
                }
                Msg::Os { job_id, msg } => self.handle_os(&job_id, msg),
                Msg::WriterAck { job_id } => {
                    if let Some(job) = self.jobs.get_mut(&job_id) {
                        job.queued_input = job.queued_input.saturating_sub(1);
                    }
                }
                Msg::ProbeDone {
                    job_id,
                    watch_id,
                    run_id,
                    outcome,
                } => {
                    self.handle_probe_done(&job_id, &watch_id, run_id, outcome);
                }
            }
            self.tick(&rx);
        }
        self.teardown(&rx);
    }

    fn teardown(&mut self, rx: &Receiver<Msg>) {
        // Wait until every owned containment group is EMPTY — not merely
        // until group leaders have exited. A TERM-ignoring descendant
        // outlives its leader; without group-emptiness waiting it would
        // never receive SIGKILL and would leak on host EOF/shutdown.
        // Escalation is per job, seeded from any stop/cleanup already in
        // progress (jobs in cleanup stages included).
        let start = Instant::now();
        let job_ids: Vec<String> = self.order.clone();
        struct Esc {
            kill_at: Instant,
            kill_sent: bool,
        }
        let mut esc: HashMap<String, Esc> = HashMap::new();
        let default_grace = Duration::from_millis(crate::protocol::DEFAULT_STOP_GRACE_MS);
        for id in &job_ids {
            let Some(job) = self.jobs.get_mut(id) else {
                continue;
            };
            let already_killed = job.stop_killed || job.cleanup_stage == CleanupStage::KillSent;
            let kill_at = if already_killed {
                start
            } else if job.cleanup_stage == CleanupStage::TermSent {
                job.cleanup_deadline
                    .unwrap_or(start + Duration::from_millis(500))
            } else if let Some(deadline) = job.stop_deadline {
                deadline
            } else {
                start + default_grace
            };
            let gone = job
                .control
                .as_ref()
                .map(|c| c.is_group_gone())
                .unwrap_or(true);
            if !gone && !already_killed {
                // Send SIGTERM to every owned group that has not had a
                // termination attempt yet in its current stage: running
                // jobs, and leaders that exited naturally while group
                // members remained (cleanup still Unchecked).
                let needs_term = job.cleanup_stage == CleanupStage::Unchecked;
                if needs_term {
                    if job.is_running() && job.stop_reason.is_none() {
                        job.stop_reason = Some(StopReason::HubShutdown);
                        job.stop_deadline = Some(start + default_grace);
                    }
                    if let Some(control) = job.control.as_mut() {
                        control.terminate();
                    }
                }
            }
            esc.insert(
                id.clone(),
                Esc {
                    kill_at,
                    kill_sent: already_killed,
                },
            );
        }
        let hard_deadline = start + Duration::from_secs(6);
        loop {
            let all_gone = job_ids.iter().all(|id| {
                self.jobs
                    .get(id)
                    .map(|j| {
                        j.control
                            .as_ref()
                            .map(|c| c.is_group_gone())
                            .unwrap_or(true)
                    })
                    .unwrap_or(true)
            });
            if all_gone || Instant::now() >= hard_deadline {
                break;
            }
            let now = Instant::now();
            for id in &job_ids {
                let Some(state) = esc.get_mut(id) else {
                    continue;
                };
                if !state.kill_sent && now >= state.kill_at {
                    state.kill_sent = true;
                    if let Some(job) = self.jobs.get_mut(id)
                        && let Some(control) = job.control.as_mut()
                    {
                        control.kill();
                    }
                }
            }
            match rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Msg::Os { job_id, msg }) => self.handle_os(&job_id, msg),
                Ok(_) => {}
                Err(_) => {}
            }
        }
        for id in &job_ids {
            if let Some(mut job) = self.jobs.remove(id) {
                job.storage.cleanup();
            }
        }
        if let Some(root) = &self.spill_root {
            let _ = std::fs::remove_dir_all(root);
        }
    }

    /// Returns true if shutdown was requested (response already sent).
    fn handle_line(&mut self, line: &str, rx: &Receiver<Msg>) -> bool {
        let value: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                let err = ApiError::validation("malformed_request", "invalid JSON");
                respond_err(&self.out_tx, 0, &err);
                return false;
            }
        };
        let id = value.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
        let op = match value.get("op").and_then(|v| v.as_str()) {
            Some(o) => o.to_string(),
            None => {
                let err = ApiError::validation("malformed_request", "missing op");
                respond_err(&self.out_tx, id, &err);
                return false;
            }
        };
        match op.as_str() {
            "hello" => {
                let result = serde_json::json!({
                    "protocol": PROTOCOL_VERSION,
                    "pid": std::process::id(),
                    "platform": std::env::consts::OS,
                    "containment": containment_kind(),
                    "limits": {
                        "hot_bytes_per_job": self.quotas.hot_bytes_per_job,
                        "job_bytes": self.quotas.job_bytes,
                        "session_bytes": self.quotas.session_bytes,
                        "active_jobs": ACTIVE_JOBS_PER_SESSION,
                        "retained_jobs": RETAINED_JOBS_PER_SESSION,
                        "watches_per_job": WATCHES_PER_JOB,
                        "watches_per_session": WATCHES_PER_SESSION,
                        "input_queue_per_job": INPUT_QUEUE_PER_JOB,
                        "max_read_bytes": MAX_READ_BYTES,
                        "max_line_bytes": crate::protocol::MAX_LINE_BYTES,
                    },
                });
                respond_ok(&self.out_tx, id, result);
                false
            }
            "launch" => {
                match self.op_launch(&value) {
                    Ok(result) => respond_ok(&self.out_tx, id, result),
                    Err(e) => respond_err(&self.out_tx, id, &e),
                }
                false
            }
            "send_input" => self.dispatch(id, &value, |c, v| c.op_send_input(v)),
            "read" => self.dispatch(id, &value, |c, v| c.op_read(v)),
            "search" => self.dispatch(id, &value, |c, v| c.op_search(v)),
            "snapshot" => self.dispatch(id, &value, |c, v| c.op_snapshot(v)),
            "resize" => self.dispatch(id, &value, |c, v| c.op_resize(v)),
            "watch_add" => self.dispatch(id, &value, |c, v| c.op_watch_add(v)),
            "watch_remove" => self.dispatch(id, &value, |c, v| c.op_watch_remove(v)),
            "watch_list" => self.dispatch(id, &value, |c, v| c.op_watch_list(v)),
            "stop" => self.dispatch(id, &value, |c, v| c.op_stop(v)),
            "dispose_job" => self.dispatch(id, &value, |c, v| c.op_dispose(v)),
            "status" => self.dispatch(id, &value, |c, v| c.op_status(v)),
            "list_jobs" => {
                let jobs: Vec<serde_json::Value> = self
                    .order
                    .iter()
                    .filter_map(|jid| self.jobs.get(jid))
                    .map(status_json)
                    .collect();
                respond_ok(&self.out_tx, id, serde_json::json!({ "jobs": jobs }));
                false
            }
            "shutdown" => {
                let stopped = self.jobs.values().filter(|j| j.is_running()).count();
                respond_ok(
                    &self.out_tx,
                    id,
                    serde_json::json!({ "farewell": { "jobs_stopped": stopped } }),
                );
                let _ = rx;
                true
            }
            other => {
                let err = ApiError::validation("unknown_op", format!("unknown op: {other}"));
                respond_err(&self.out_tx, id, &err);
                false
            }
        }
    }

    fn dispatch<F>(&mut self, id: u64, value: &serde_json::Value, f: F) -> bool
    where
        F: FnOnce(&mut Self, &serde_json::Value) -> ApiResult<serde_json::Value>,
    {
        match f(self, value) {
            Ok(result) => respond_ok(&self.out_tx, id, result),
            Err(e) => respond_err(&self.out_tx, id, &e),
        }
        false
    }

    fn job_mut(&mut self, job_id: &str) -> ApiResult<&mut Job> {
        self.jobs
            .get_mut(job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))
    }

    fn resolve_stream(&self, job: &Job, requested: &Option<String>) -> ApiResult<StreamId> {
        let default = if job.mode == LaunchMode::Pty {
            StreamId::Merged
        } else {
            StreamId::Stdout
        };
        match requested.as_deref() {
            None => Ok(default),
            Some(name) => {
                let id = StreamId::from_name(name)
                    .ok_or_else(|| ApiError::validation("invalid_value", "unknown stream"))?;
                if job.mode == LaunchMode::Pty && id != StreamId::Merged {
                    return Err(ApiError::validation(
                        "stream_mode_mismatch",
                        "PTY jobs only have the merged stream",
                    ));
                }
                Ok(id)
            }
        }
    }
}

type ParseResult<T> = ApiResult<T>;

fn parse_params<T: serde::de::DeserializeOwned>(value: &serde_json::Value) -> ParseResult<T> {
    serde_json::from_value(value.clone()).map_err(|_| {
        ApiError::validation(
            "invalid_field",
            "request fields are missing or have wrong types",
        )
    })
}

fn field_str<'a>(value: &'a serde_json::Value, field: &str) -> ApiResult<&'a str> {
    value.get(field).and_then(|v| v.as_str()).ok_or_else(|| {
        ApiError::validation(
            "missing_field",
            format!("missing or non-string field: {field}"),
        )
    })
}

fn status_json(job: &Job) -> serde_json::Value {
    let mut obj = serde_json::json!({
        "job_id": job.job_id,
        "mode": job.mode.name(),
        "state": job.state_name(),
        "started_at_ms": job.started_at_ms,
        "revision": job.revision,
        "notify_mode": job.notify_mode,
        "watches": job.watches.len(),
    });
    let map = obj.as_object_mut().expect("object");
    if let Some(label) = &job.label {
        map.insert("label".to_string(), serde_json::json!(label));
    }
    if let Some(pid) = job.pid {
        map.insert("pid".to_string(), serde_json::json!(pid));
    }
    if let Some(timeout) = job.timeout_ms {
        map.insert("timeout_ms".to_string(), serde_json::json!(timeout));
    }
    if let (Some(ended), Some(duration)) = (job.ended_at_ms, job.duration_ms) {
        map.insert("ended_at_ms".to_string(), serde_json::json!(ended));
        map.insert("duration_ms".to_string(), serde_json::json!(duration));
    }
    if let Some(outcome) = &job.outcome {
        map.insert("outcome".to_string(), outcome.clone());
    }
    if let Some(cleanup) = &job.cleanup {
        map.insert("cleanup".to_string(), cleanup.clone());
    }
    let mut written = serde_json::Map::new();
    let mut retained = serde_json::Map::new();
    for stream in job.storage.streams() {
        if let Some(store) = job.storage.store(stream) {
            written.insert(stream.name().to_string(), serde_json::json!(store.written));
            retained.insert(
                stream.name().to_string(),
                serde_json::json!(store.retained_from),
            );
        }
    }
    map.insert("written".to_string(), serde_json::Value::Object(written));
    map.insert(
        "retained_from".to_string(),
        serde_json::Value::Object(retained),
    );
    obj
}
