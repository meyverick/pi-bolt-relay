//! Launch / input / read operators (coordinator methods).

use serde::Deserialize;

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::*;

#[derive(Deserialize)]
struct LaunchParams {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    env: Option<HashMap<String, String>>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    cols: Option<u32>,
    #[serde(default)]
    rows: Option<u32>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    notify_mode: Option<String>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    watches: Vec<WatchDefRaw>,
}

#[derive(Deserialize)]
struct SendInputParams {
    job_id: String,
    kind: String,
    #[serde(default)]
    data: Option<String>,
    #[serde(default)]
    keys: Option<Vec<String>>,
    #[serde(default)]
    expected_revision: Option<u64>,
}

#[derive(Deserialize)]
struct ReadParams {
    job_id: String,
    #[serde(default)]
    stream: Option<String>,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    tail_bytes: Option<u64>,
    #[serde(default)]
    max_bytes: Option<u64>,
    #[serde(default)]
    max_lines: Option<u64>,
}

impl Coordinator {
    pub(super) fn op_launch(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: LaunchParams = parse_params(value)?;
        if !check_text(&params.command, MAX_COMMAND_CHARS) {
            let code = if params.command.trim().is_empty() {
                "command_blank"
            } else {
                "invalid_value"
            };
            return Err(ApiError::validation(
                code,
                "command must be non-blank, <=4096 chars, NUL-free",
            ));
        }
        if params.args.len() > MAX_ARGUMENTS {
            return Err(ApiError::validation(
                "too_many_arguments",
                "at most 128 arguments",
            ));
        }
        for arg in &params.args {
            if arg.chars().count() > MAX_ARGUMENT_CHARS || arg.contains('\0') {
                return Err(ApiError::validation(
                    "argument_too_long",
                    "argument exceeds 8192 chars or contains NUL",
                ));
            }
        }
        let mode = match params.mode.as_deref() {
            None | Some("pipe") => LaunchMode::Pipe,
            Some("pty") => LaunchMode::Pty,
            Some(_) => {
                return Err(ApiError::validation(
                    "invalid_value",
                    "mode must be 'pipe' or 'pty'",
                ));
            }
        };
        let cols: u16 = match (mode, params.cols) {
            (LaunchMode::Pty, Some(c)) if (1..=u32::from(SCREEN_MAX_COLS)).contains(&c) => c as u16,
            (LaunchMode::Pty, Some(_)) => {
                return Err(ApiError::validation(
                    "cols_out_of_range",
                    "cols must be 1..240",
                ));
            }
            _ => 80,
        };
        let rows: u16 = match (mode, params.rows) {
            (LaunchMode::Pty, Some(r)) if (1..=u32::from(SCREEN_MAX_ROWS)).contains(&r) => r as u16,
            (LaunchMode::Pty, Some(_)) => {
                return Err(ApiError::validation(
                    "rows_out_of_range",
                    "rows must be 1..100",
                ));
            }
            _ => 24,
        };
        if let Some(timeout) = params.timeout_ms
            && (!(1..=MAX_TIMER_MS).contains(&timeout))
        {
            return Err(ApiError::validation(
                "invalid_duration",
                "timeout_ms out of range",
            ));
        }
        let notify_mode = match params.notify_mode.as_deref() {
            None => if mode == LaunchMode::Pty {
                "adaptive"
            } else {
                "custom"
            }
            .to_string(),
            Some(n @ ("silent" | "lifecycle" | "custom" | "adaptive")) => n.to_string(),
            Some(_) => return Err(ApiError::validation("invalid_value", "unknown notify_mode")),
        };
        if let Some(label) = &params.label
            && !check_text(label, MAX_LABEL_CHARS)
        {
            return Err(ApiError::validation("invalid_value", "label invalid"));
        }
        // Effective environment.
        let effective_env: std::collections::HashMap<String, String> = match &params.env {
            Some(env) => {
                validate_env(env)?;
                sanitize_environment(env)
            }
            None => sanitize_environment(&self.parent_env),
        };
        // Cwd.
        let cwd = match &params.cwd {
            Some(c) => {
                if !check_text(c, MAX_PATH_CHARS) {
                    return Err(ApiError::validation("invalid_value", "cwd invalid"));
                }
                let candidate = PathBuf::from(c);
                if candidate.is_absolute() {
                    candidate
                } else {
                    std::env::current_dir()
                        .unwrap_or_else(|_| PathBuf::from("."))
                        .join(candidate)
                }
            }
            None => std::env::current_dir()
                .map_err(|_| ApiError::spawn("cwd_not_found", "cannot determine cwd"))?,
        };
        match std::fs::metadata(&cwd) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(ApiError::spawn(
                    "cwd_not_directory",
                    format!("cwd is not a directory: {}", cwd.display()),
                ));
            }
            Err(_) => {
                return Err(ApiError::spawn(
                    "cwd_not_found",
                    format!("cwd not found: {}", cwd.display()),
                ));
            }
        }
        // Watches batch validation before any spawn.
        if params.watches.len() > WATCHES_PER_JOB {
            return Err(ApiError::new(
                "watch",
                "watch_quota_exceeded",
                "too many watches for one job",
            ));
        }
        if self.session_watches() + params.watches.len() > WATCHES_PER_SESSION {
            return Err(ApiError::new(
                "watch",
                "watch_quota_exceeded",
                "session watch limit reached",
            ));
        }
        let mut normalized_watches = Vec::new();
        for w in &params.watches {
            normalized_watches.push(validate_watch_def(w, mode)?);
        }
        if self.active_jobs() >= ACTIVE_JOBS_PER_SESSION {
            return Err(ApiError::validation(
                "job_quota_exceeded",
                "active job limit reached",
            ));
        }
        // Resolution.
        let resolution_env = resolution_environment(
            &effective_env,
            &sanitize_environment(&self.parent_env),
            self.windows,
        );
        let resolution = resolve_executable(
            &params.command,
            &cwd.to_string_lossy(),
            &resolution_env,
            self.windows,
            &|candidate| real_stat(std::path::Path::new(candidate)),
        );
        let exe = match resolution {
            Resolution::Resolved {
                path,
                interpreter_required,
            } => {
                if interpreter_required {
                    return Err(ApiError::spawn(
                        "interpreter_required",
                        "batch/script files require an interpreter and are never run directly",
                    ));
                }
                PathBuf::from(path)
            }
            Resolution::NotFound => {
                return Err(ApiError::spawn(
                    "executable_not_found",
                    format!(
                        "executable not found: {}",
                        truncate_bytes(&params.command, 128)
                    ),
                ));
            }
            Resolution::NotExecutable { path } => {
                return Err(ApiError::spawn(
                    "not_executable",
                    format!("not executable: {}", truncate_bytes(&path, 256)),
                ));
            }
        };
        // The sidecar's own process runs with env; exec needs absolute-ish
        // exe for relative resolutions already rooted at cwd (resolution
        // returns cwd-rooted candidates for separator paths and PATH-joined
        // absolute-or-cwd-rooted candidates for bare names).
        let exe = if exe.is_absolute() {
            exe
        } else {
            cwd.join(&exe)
        };
        let mut argv = vec![params.command.clone()];
        argv.extend(params.args.iter().cloned());
        let mut spec_env: Vec<(String, String)> = effective_env
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        spec_env.sort();
        // PATH for the child itself: leave effective env untouched (resolution
        // fallback is resolution-only). execve uses the resolved exe path.
        let spec = LaunchSpec {
            exe,
            argv,
            cwd: cwd.clone(),
            env: spec_env,
            mode,
            cols,
            rows,
        };

        let job_id = format!("job-{}", self.next_job);
        self.next_job += 1;
        let spill_dir = self.spill_root.as_ref().map(|root| root.join(&job_id));
        let storage = JobStorage::new(
            &job_id,
            mode == LaunchMode::Pty,
            spill_dir,
            self.quotas.job_bytes,
            self.quotas.hot_bytes_per_job,
        );

        let spawned = match spawn(&spec) {
            Ok(s) => s,
            Err(e) => {
                let mut storage = storage;
                storage.cleanup();
                return Err(e);
            }
        };
        let crate::os::Spawned {
            pid,
            stdin,
            outputs,
            control,
            waiter,
        } = spawned;
        let readers_total = outputs.len();
        let (writer_tx, writer_rx) = match stdin {
            Some(mut w) => {
                let (tx, rx_cmd) = std::sync::mpsc::channel::<WriteCmd>();
                let ack_tx = self.msg_tx.clone();
                let ack_job = job_id.clone();
                std::thread::spawn(move || {
                    while let Ok(cmd) = rx_cmd.recv() {
                        match cmd {
                            WriteCmd::Bytes(bytes) => {
                                let _ = w.write_all(&bytes);
                                let _ = w.flush();
                                let _ = ack_tx.send(Msg::WriterAck {
                                    job_id: ack_job.clone(),
                                });
                            }
                            WriteCmd::Eof => {
                                let _ = w.flush();
                                let _ = ack_tx.send(Msg::WriterAck {
                                    job_id: ack_job.clone(),
                                });
                                break;
                            }
                        }
                    }
                });
                (Some(tx), None::<std::sync::mpsc::Receiver<WriteCmd>>)
            }
            None => (None, None),
        };
        let _ = writer_rx;
        let now = Instant::now();
        let mut job = Job {
            job_id: job_id.clone(),
            mode,
            label: params.label.clone(),
            notify_mode,
            timeout_ms: params.timeout_ms,
            timeout_at: params.timeout_ms.map(|t| now + Duration::from_millis(t)),
            started_at_ms: now_ms(),
            pid,
            storage,
            screen: if mode == LaunchMode::Pty {
                Some(Box::new(Vt100Screen::new(cols, rows)))
            } else {
                None
            },
            revision: 0,
            control: Some(control),
            writer_tx,
            queued_input: 0,
            stdin_closed: false,
            physical_exit: None,
            exited_at: None,
            readers_total,
            readers_done: HashSet::new(),
            stop_reason: None,
            stop_deadline: None,
            stop_killed: false,
            cleanup_stage: CleanupStage::Unchecked,
            cleanup_deadline: None,
            outcome: None,
            cleanup: None,
            ended_at_ms: None,
            duration_ms: None,
            watches: Vec::new(),
            prompt: PromptDetector::new(),
            last_output_at: now,
            disposing: false,
            leader_exit_notified: false,
        };

        // Register watches before reader threads feed output.
        for nw in normalized_watches {
            let watch_id = format!("watch-{}", self.next_watch);
            self.next_watch += 1;
            job.watches.push(WatchState::new(
                watch_id.clone(),
                nw,
                now_ms(),
                now,
                job.last_output_at,
            ));
            if job.watches.len() <= 1000 {
                // ids collected below from job state
            }
            let _ = watch_id;
        }
        let watch_ids: Vec<String> = job.watches.iter().map(|w| w.watch_id.clone()).collect();

        self.jobs.insert(job_id.clone(), job);
        self.order.push(job_id.clone());

        // Reader threads (one per output stream) and the waiter thread.
        for (stream, mut reader) in outputs {
            let tx = self.msg_tx.clone();
            let jid = job_id.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 16 * 1024];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let msg = OsMsg::Output {
                                stream,
                                bytes: buf[..n].to_vec(),
                            };
                            if tx
                                .send(Msg::Os {
                                    job_id: jid.clone(),
                                    msg,
                                })
                                .is_err()
                            {
                                return;
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                let _ = tx.send(Msg::Os {
                    job_id: jid,
                    msg: OsMsg::ReaderDone { stream },
                });
            });
        }
        {
            let tx = self.msg_tx.clone();
            let jid = job_id.clone();
            std::thread::spawn(move || {
                let status = waiter();
                let _ = tx.send(Msg::Os {
                    job_id: jid,
                    msg: OsMsg::Exited { status },
                });
            });
        }

        let mut result = serde_json::json!({
            "job_id": job_id,
            "mode": mode.name(),
            "state": "running",
            "revision": 0,
            "started_at_ms": now_ms(),
            "notify_mode": self.jobs.get(&job_id).map(|j| j.notify_mode.clone()).unwrap_or_default(),
        });
        if let Some(pid) = self.jobs.get(&job_id).and_then(|j| j.pid) {
            result
                .as_object_mut()
                .expect("object")
                .insert("pid".to_string(), serde_json::json!(pid));
        }
        if let Some(note) = containment_note() {
            result
                .as_object_mut()
                .expect("object")
                .insert("containment_note".to_string(), serde_json::json!(note));
        }
        if !watch_ids.is_empty() {
            let watches_json: Vec<serde_json::Value> = watch_ids
                .iter()
                .map(|id| serde_json::json!({ "watch_id": id }))
                .collect();
            result
                .as_object_mut()
                .expect("object")
                .insert("watches".to_string(), serde_json::json!(watches_json));
        }
        Ok(result)
    }

    pub(super) fn op_send_input(
        &mut self,
        value: &serde_json::Value,
    ) -> ApiResult<serde_json::Value> {
        let params: SendInputParams = parse_params(value)?;
        let job = self.job_mut(&params.job_id)?;
        let current_revision = job.revision;
        let stale =
            |job: &Job| Ok(serde_json::json!({ "status": "stale", "revision": job.revision }));
        if let Some(expected) = params.expected_revision
            && expected != current_revision
        {
            return stale(job);
        }
        if !job.is_running() || job.stdin_closed && params.kind != "eof" {
            return Ok(serde_json::json!({ "status": "closed", "revision": current_revision }));
        }
        if job.queued_input >= INPUT_QUEUE_PER_JOB {
            return Ok(serde_json::json!({ "status": "busy", "revision": current_revision }));
        }
        let mode = job.mode;
        let bytes_result: Result<Vec<u8>, &'static str> = match params.kind.as_str() {
            "text" => {
                let data = params.data.clone().unwrap_or_default();
                if data.chars().count() > MAX_INPUT_CHARS {
                    return Err(ApiError::validation(
                        "invalid_value",
                        "input exceeds 8192 chars",
                    ));
                }
                Ok(data.into_bytes())
            }
            "line" => {
                let data = params.data.clone().unwrap_or_default();
                if data.chars().count() > MAX_INPUT_CHARS {
                    return Err(ApiError::validation(
                        "invalid_value",
                        "input exceeds 8192 chars",
                    ));
                }
                let terminator = if mode == LaunchMode::Pty { "\r" } else { "\n" };
                Ok(format!("{data}{terminator}").into_bytes())
            }
            "key" => {
                if mode != LaunchMode::Pty {
                    return Ok(
                        serde_json::json!({ "status": "unsupported", "revision": current_revision }),
                    );
                }
                let keys: Vec<String> = match (&params.keys, &params.data) {
                    (Some(k), _) => k.clone(),
                    (None, Some(d)) => vec![d.clone()],
                    (None, None) => {
                        return Err(ApiError::validation(
                            "missing_field",
                            "key input requires keys or data",
                        ));
                    }
                };
                if keys.is_empty() || keys.len() > MAX_KEYS {
                    return Err(ApiError::validation(
                        "invalid_value",
                        "keys must contain 1..64 entries",
                    ));
                }
                let mut out = Vec::new();
                for k in &keys {
                    match encode_terminal_key(k) {
                        Ok(b) => out.extend_from_slice(&b),
                        Err(_) => {
                            return Ok(
                                serde_json::json!({ "status": "unsupported", "revision": current_revision }),
                            );
                        }
                    }
                }
                Ok(out)
            }
            "eof" => Ok(Vec::new()),
            _ => {
                return Err(ApiError::validation(
                    "invalid_value",
                    "kind must be text|line|key|eof",
                ));
            }
        };
        let bytes = match bytes_result {
            Ok(b) => b,
            Err(_) => unreachable!("bytes_result only carries Ok paths"),
        };
        let Some(tx) = job.writer_tx.clone() else {
            return Ok(serde_json::json!({ "status": "closed", "revision": current_revision }));
        };
        let is_eof = params.kind == "eof";
        if is_eof && mode == LaunchMode::Pty {
            let _ = tx.send(WriteCmd::Bytes(vec![4]));
        } else if is_eof {
            let _ = tx.send(WriteCmd::Eof);
            job.stdin_closed = true;
        } else {
            let _ = tx.send(WriteCmd::Bytes(bytes));
        }
        job.queued_input += 1;
        job.revision += 1;
        job.prompt.note_input_dispatched();
        let revision = job.revision;
        Ok(serde_json::json!({ "status": "ok", "revision": revision }))
    }

    pub(super) fn op_read(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: ReadParams = parse_params(value)?;
        let max_bytes = params.max_bytes.unwrap_or(DEFAULT_READ_BYTES);
        if max_bytes == 0 || max_bytes > MAX_READ_BYTES {
            return Err(ApiError::validation(
                "invalid_value",
                "max_bytes must be 1..1048576",
            ));
        }
        if let Some(lines) = params.max_lines
            && (lines == 0 || lines > MAX_OUTPUT_LINES)
        {
            return Err(ApiError::validation(
                "invalid_value",
                "max_lines must be 1..1000",
            ));
        }
        let job = self
            .jobs
            .get(&params.job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        let stream = self.resolve_stream(job, &params.stream)?;
        let Some(store) = job.storage.store(stream) else {
            return Err(ApiError::validation(
                "stream_mode_mismatch",
                "stream not available for this job",
            ));
        };
        let offset = match (params.offset, params.tail_bytes) {
            (Some(o), _) => o,
            (None, Some(t)) => store.written.saturating_sub(t),
            (None, None) => 0,
        };
        let out = job
            .storage
            .read(stream, offset, max_bytes)
            .ok_or_else(|| ApiError::validation("stream_mode_mismatch", "stream not available"))?;
        let mut bytes = out.bytes;
        let mut end = out.end;
        let mut truncated = out.truncated;
        if let Some(lines) = params.max_lines {
            let mut seen = 0u64;
            let mut cut: Option<usize> = None;
            for (idx, b) in bytes.iter().enumerate() {
                if *b == b'\n' {
                    seen += 1;
                    if seen == lines {
                        cut = Some(idx + 1);
                        break;
                    }
                }
            }
            if let Some(c) = cut {
                if c < bytes.len() {
                    truncated = true;
                }
                bytes.truncate(c);
                end = out.start + bytes.len() as u64;
            }
        }
        let gaps: Vec<serde_json::Value> = out
            .gaps
            .iter()
            .map(|&(s, e)| serde_json::json!({ "stream": stream.name(), "start": s, "end": e }))
            .collect();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        Ok(serde_json::json!({
            "job_id": params.job_id,
            "stream": stream.name(),
            "start": out.start,
            "end": end,
            "written": out.written,
            "retained_from": out.retained_from,
            "text": text,
            "bytes_b64": base64_encode(&bytes),
            "truncated": truncated,
            "gaps": gaps,
        }))
    }
}
