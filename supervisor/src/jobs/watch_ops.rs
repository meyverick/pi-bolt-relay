//! Snapshot / resize / watch / stop / dispose / status operators.

use serde::Deserialize;

use std::time::{Duration, Instant};

use super::engine::{eval_screen_match, transporting_terminal};
use super::*;

#[derive(Deserialize)]
struct JobIdParams {
    job_id: String,
}

#[derive(Deserialize)]
struct StopParams {
    job_id: String,
    #[serde(default)]
    grace_ms: Option<u64>,
}

#[derive(Deserialize)]
struct WatchAddParams {
    job_id: String,
    watch: WatchDefRaw,
}

#[derive(Deserialize)]
struct WatchRemoveParams {
    job_id: String,
    watch_id: String,
}

#[derive(Deserialize)]
struct ResizeParams {
    job_id: String,
    cols: u32,
    rows: u32,
}

impl Coordinator {
    pub(super) fn op_snapshot(
        &mut self,
        value: &serde_json::Value,
    ) -> ApiResult<serde_json::Value> {
        let job_id = field_str(value, "job_id")?.to_string();
        let job = self
            .jobs
            .get(&job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        if job.mode != LaunchMode::Pty {
            return Err(ApiError::validation(
                "unsupported_mode",
                "snapshot requires PTY mode",
            ));
        }
        let Some(screen) = &job.screen else {
            return Err(ApiError::validation(
                "unsupported_mode",
                "no screen emulator for this job",
            ));
        };
        let snap = screen.snapshot();
        Ok(serde_json::json!({
            "job_id": job_id,
            "revision": job.revision,
            "text": snap.text,
            "truncated": snap.truncated,
            "cols": snap.cols,
            "rows": snap.rows,
            "cursor": snap.cursor,
            "alternate_screen": snap.alternate_screen,
        }))
    }

    pub(super) fn op_resize(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: ResizeParams = parse_params(value)?;
        if !(1..=u32::from(SCREEN_MAX_COLS)).contains(&params.cols) {
            return Err(ApiError::validation(
                "cols_out_of_range",
                "cols must be 1..240",
            ));
        }
        if !(1..=u32::from(SCREEN_MAX_ROWS)).contains(&params.rows) {
            return Err(ApiError::validation(
                "rows_out_of_range",
                "rows must be 1..100",
            ));
        }
        let job = self.job_mut(&params.job_id)?;
        if job.mode != LaunchMode::Pty {
            return Err(ApiError::validation(
                "unsupported_mode",
                "resize requires PTY mode",
            ));
        }
        let cols = params.cols as u16;
        let rows = params.rows as u16;
        if let Some(screen) = job.screen.as_mut() {
            screen.resize(cols, rows);
        }
        if let Some(control) = job.control.as_mut() {
            control.resize(cols, rows);
        }
        job.revision += 1;
        Ok(serde_json::json!({
            "job_id": params.job_id, "cols": cols, "rows": rows, "revision": job.revision,
        }))
    }

    pub(super) fn op_watch_add(
        &mut self,
        value: &serde_json::Value,
    ) -> ApiResult<serde_json::Value> {
        let params: WatchAddParams = parse_params(value)?;
        let mode = {
            let job = self
                .jobs
                .get(&params.job_id)
                .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
            job.mode
        };
        let normalized = validate_watch_def(&params.watch, mode)?;
        if self.session_watches() + 1 > WATCHES_PER_SESSION {
            return Err(ApiError::new(
                "watch",
                "watch_quota_exceeded",
                "session watch limit reached",
            ));
        }
        let watch_id = format!("watch-{}", self.next_watch);
        self.next_watch += 1;
        let now = Instant::now();
        let echo = normalized.to_json();
        let job = self.job_mut(&params.job_id)?;
        if job.watches.len() >= WATCHES_PER_JOB {
            return Err(ApiError::new(
                "watch",
                "watch_quota_exceeded",
                "per-job watch limit reached",
            ));
        }
        let last_output = job.last_output_at;
        let mut state = WatchState::new(watch_id.clone(), normalized, now_ms(), now, last_output);
        // Initial evaluation (output retained tail / screen / terminal).
        let mut initial_fire: Option<(usize, Option<String>, Option<StreamId>)> = None;
        let mut terminal_fire = false;
        match &state.condition {
            crate::watches::Condition::Output {
                query,
                pattern,
                regex,
                stream,
            } => {
                let streams: Vec<StreamId> = match stream {
                    Some(s) => vec![*s],
                    None => {
                        if job.mode == LaunchMode::Pty {
                            vec![StreamId::Merged]
                        } else {
                            vec![StreamId::Stdout, StreamId::Stderr]
                        }
                    }
                };
                for s in streams {
                    let text = job.storage.window(s, 0, u64::MAX).unwrap_or_default();
                    // Only the trailing 32 KiB participates in initial scan.
                    let start = text.len().saturating_sub(32 * 1024);
                    let matcher = state
                        .output_matchers
                        .entry(s)
                        .or_insert_with(|| OutputMatcher::new(*pattern, query, regex.clone()));
                    let (count, first) = matcher.feed(&text[start..]);
                    if count > 0 && initial_fire.is_none() {
                        initial_fire = Some((count, first, Some(s)));
                    }
                }
            }
            crate::watches::Condition::Screen { .. } => {
                if let Some(screen) = &job.screen {
                    let snap = screen.snapshot();
                    if let Some((count, excerpt)) = eval_screen_match(&state.condition, &snap.text)
                    {
                        state.screen_fingerprint = Some(snap.fingerprint);
                        initial_fire = Some((count, excerpt, None));
                    }
                }
            }
            crate::watches::Condition::Terminal if job.is_exited() => {
                terminal_fire = true;
            }
            _ => {}
        }
        let recurrence = state.recurrence;
        match recurrence {
            crate::watches::Recurrence::Once => {
                // Fire below after push (or now for terminal).
            }
            crate::watches::Recurrence::Recurring => {}
        }
        job.watches.push(state);
        if terminal_fire {
            let (outcome, cleanup, duration) = {
                let j = self.jobs.get(&params.job_id).expect("job exists");
                transporting_terminal(j)
            };
            self.fire_watch(
                &params.job_id,
                &watch_id,
                1,
                None,
                None,
                Some((outcome, cleanup, duration)),
            );
        } else if let Some((count, excerpt, stream)) = initial_fire {
            self.fire_watch(&params.job_id, &watch_id, count, excerpt, stream, None);
        }
        Ok(serde_json::json!({ "watch_id": watch_id, "watch": echo }))
    }

    pub(super) fn op_watch_remove(
        &mut self,
        value: &serde_json::Value,
    ) -> ApiResult<serde_json::Value> {
        let params: WatchRemoveParams = parse_params(value)?;
        let job = self
            .jobs
            .get(&params.job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        let removed = job.watches.iter().any(|w| w.watch_id == params.watch_id);
        if removed {
            let job = self.job_mut(&params.job_id)?;
            job.watches.retain(|w| w.watch_id != params.watch_id);
        }
        Ok(serde_json::json!({ "removed": removed }))
    }

    pub(super) fn op_watch_list(
        &mut self,
        value: &serde_json::Value,
    ) -> ApiResult<serde_json::Value> {
        let params: JobIdParams = parse_params(value)?;
        let job = self
            .jobs
            .get(&params.job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        let watches: Vec<serde_json::Value> = job
            .watches
            .iter()
            .map(|w| {
                serde_json::json!({
                    "watch_id": w.watch_id,
                    "condition": w.condition.to_json(),
                    "recurrence": w.recurrence.name(),
                    "created_at_ms": w.created_at_ms,
                })
            })
            .collect();
        Ok(serde_json::json!({ "watches": watches }))
    }

    pub(super) fn op_stop(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: StopParams = parse_params(value)?;
        let grace_ms = params.grace_ms.unwrap_or(DEFAULT_STOP_GRACE_MS);
        if grace_ms > MAX_TIMER_MS {
            return Err(ApiError::validation(
                "invalid_duration",
                "grace_ms out of range",
            ));
        }
        let job = self.job_mut(&params.job_id)?;
        if job.is_exited() {
            return Ok(serde_json::json!({ "job_id": params.job_id, "state": "exited" }));
        }
        if job.stop_reason.is_none() && job.is_running() {
            job.stop_reason = Some(StopReason::Requested);
            job.stop_deadline = Some(Instant::now() + Duration::from_millis(grace_ms));
            if let Some(control) = job.control.as_mut() {
                control.terminate();
            }
        }
        Ok(serde_json::json!({ "job_id": params.job_id, "state": "stopping" }))
    }

    pub(super) fn op_dispose(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: StopParams = parse_params(value)?;
        let grace_ms = params.grace_ms.unwrap_or(DEFAULT_STOP_GRACE_MS);
        if grace_ms > MAX_TIMER_MS {
            return Err(ApiError::validation(
                "invalid_duration",
                "grace_ms out of range",
            ));
        }
        let exists = self.jobs.contains_key(&params.job_id);
        if !exists {
            return Err(ApiError::new(
                "unknown_job",
                "unknown_job",
                "unknown job_id",
            ));
        }
        let job = self.job_mut(&params.job_id)?;
        if job.is_exited() {
            job.storage.cleanup();
            self.jobs.remove(&params.job_id);
            self.order.retain(|id| id != &params.job_id);
            return Ok(
                serde_json::json!({ "job_id": params.job_id, "disposed": true, "state": "disposed" }),
            );
        }
        job.disposing = true;
        if job.stop_reason.is_none() && job.is_running() {
            job.stop_reason = Some(StopReason::Requested);
            job.stop_deadline = Some(Instant::now() + Duration::from_millis(grace_ms));
            if let Some(control) = job.control.as_mut() {
                control.terminate();
            }
        }
        Ok(serde_json::json!({ "job_id": params.job_id, "disposed": true, "state": "disposing" }))
    }

    pub(super) fn op_status(&mut self, value: &serde_json::Value) -> ApiResult<serde_json::Value> {
        let params: JobIdParams = parse_params(value)?;
        let job = self
            .jobs
            .get(&params.job_id)
            .ok_or_else(|| ApiError::new("unknown_job", "unknown_job", "unknown job_id"))?;
        Ok(status_json(job))
    }

    // -- event handling -----------------------------------------------------
}
