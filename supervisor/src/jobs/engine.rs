//! Engine: OS event handling, watch firing, tick timers, finalization.

use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use super::*;

impl Coordinator {
    pub(super) fn handle_os(&mut self, job_id: &str, msg: OsMsg) {
        match msg {
            OsMsg::Output { stream, bytes } => self.handle_output(job_id, stream, &bytes),
            OsMsg::ReaderDone { stream } => {
                if let Some(job) = self.jobs.get_mut(job_id) {
                    job.readers_done.insert(stream);
                }
            }
            OsMsg::Exited { status } => {
                if let Some(job) = self.jobs.get_mut(job_id)
                    && job.physical_exit.is_none()
                {
                    job.physical_exit = Some(status);
                    job.exited_at = Some(Instant::now());
                }
            }
        }
    }

    pub(super) fn handle_output(&mut self, job_id: &str, stream: StreamId, bytes: &[u8]) {
        // Collect prompt/screen side effects first to satisfy the borrow checker.
        let mut prompt_hit: Option<(String, String, String, u64)> = None; // kind, excerpt, fingerprint, revision placeholder
        let mut screen_fires: Vec<(String, usize, Option<String>)> = Vec::new();
        let mut output_fires: Vec<(String, usize, Option<String>, StreamId)> = Vec::new();
        let mut gap_streams: Vec<StreamId> = Vec::new();
        {
            let Some(job) = self.jobs.get_mut(job_id) else {
                return;
            };
            match stream {
                StreamId::Stdout => {
                    job.storage.append(StreamId::Stdout, bytes);
                    job.storage.append(StreamId::Merged, bytes);
                }
                StreamId::Stderr => {
                    job.storage.append(StreamId::Stderr, bytes);
                    job.storage.append(StreamId::Merged, bytes);
                }
                StreamId::Merged => {
                    job.storage.append(StreamId::Merged, bytes);
                }
            }
            job.revision += 1;
            job.last_output_at = Instant::now();
            let text_lossy = String::from_utf8_lossy(bytes).into_owned();
            if job.mode == LaunchMode::Pty {
                if let Some(screen) = job.screen.as_mut() {
                    let before_fp = screen.snapshot().fingerprint;
                    screen.process(bytes);
                    let snap = screen.snapshot();
                    if snap.fingerprint != before_fp {
                        job.revision += 1;
                    }
                    for watch in job.watches.iter_mut() {
                        if let crate::watches::Condition::Screen { .. } = &watch.condition {
                            if let Some((count, excerpt)) =
                                eval_screen_match(&watch.condition, &snap.text)
                            {
                                if watch.recurrence == crate::watches::Recurrence::Recurring
                                    && watch.screen_fingerprint == Some(snap.fingerprint)
                                {
                                    continue;
                                }
                                watch.screen_fingerprint = Some(snap.fingerprint);
                                screen_fires.push((watch.watch_id.clone(), count, excerpt));
                            } else {
                                watch.screen_fingerprint = None;
                            }
                        }
                    }
                    if job.adaptive()
                        && let Some(hit) = job.prompt.feed_screen(&snap.text)
                    {
                        prompt_hit = Some((
                            hit.kind.to_string(),
                            hit.excerpt,
                            hit.fingerprint,
                            job.revision,
                        ));
                    }
                }
            } else if job.adaptive()
                && !bytes.ends_with(b"\n")
                && let Some(hit) = job.prompt.feed_output(&text_lossy)
            {
                prompt_hit = Some((
                    hit.kind.to_string(),
                    hit.excerpt,
                    hit.fingerprint,
                    job.revision,
                ));
            }
            // If this append evicted retained bytes, streaming matchers
            // must not match across the gap.
            let evicted_now = job
                .storage
                .store(stream)
                .map(|s| {
                    let from = s.written.saturating_sub(bytes.len() as u64);
                    !s.gaps_in(from, s.written).is_empty()
                })
                .unwrap_or(false);
            // Streamed output watches.
            let watch_ids: Vec<String> = job.watches.iter().map(|w| w.watch_id.clone()).collect();
            for wid in watch_ids {
                let Some(watch) = job.watches.iter_mut().find(|w| w.watch_id == wid) else {
                    continue;
                };
                let crate::watches::Condition::Output {
                    query,
                    pattern,
                    regex,
                    stream: wstream,
                } = &watch.condition
                else {
                    continue;
                };
                if let Some(ws) = wstream
                    && *ws != stream
                {
                    continue;
                }
                let query = query.clone();
                let pattern = *pattern;
                let regex = regex.clone();
                let matcher = watch
                    .output_matchers
                    .entry(stream)
                    .or_insert_with(|| OutputMatcher::new(pattern, &query, regex));
                if evicted_now {
                    matcher.reset();
                }
                let (count, first) = matcher.feed(bytes);
                if count > 0 {
                    output_fires.push((wid, count, first, stream));
                }
            }
            let _ = &mut gap_streams;
        }
        // Session quota enforcement (evict oldest job-wide).
        loop {
            let total = self.session_retained();
            if total <= self.quotas.session_bytes {
                break;
            }
            let excess = total - self.quotas.session_bytes;
            let victim_id = self
                .jobs
                .iter()
                .max_by_key(|(_, j)| j.storage.retained_total())
                .map(|(id, _)| id.clone());
            match victim_id {
                Some(vid) => {
                    let before = self
                        .jobs
                        .get(&vid)
                        .map(|j| j.storage.retained_total())
                        .unwrap_or(0);
                    if let Some(victim) = self.jobs.get_mut(&vid) {
                        victim.storage.evict_oldest(excess);
                    }
                    let after = self
                        .jobs
                        .get(&vid)
                        .map(|j| j.storage.retained_total())
                        .unwrap_or(0);
                    if after >= before {
                        break;
                    }
                }
                None => break,
            }
        }
        for (wid, count, excerpt) in screen_fires {
            self.fire_watch(job_id, &wid, count, excerpt, None, None);
        }
        for (wid, count, excerpt, stream) in output_fires {
            self.fire_watch(job_id, &wid, count, excerpt, Some(stream), None);
        }
        if let Some((kind, excerpt, fingerprint, revision)) = prompt_hit {
            let revision = self
                .jobs
                .get(job_id)
                .map(|j| j.revision)
                .unwrap_or(revision);
            self.emit(
                job_id,
                "possible_input",
                serde_json::json!({
                    "kind": kind,
                    "excerpt": excerpt,
                    "fingerprint": fingerprint,
                    "revision": revision,
                }),
            );
        }
    }

    pub(super) fn fire_watch(
        &mut self,
        job_id: &str,
        watch_id: &str,
        count: usize,
        excerpt: Option<String>,
        stream: Option<StreamId>,
        terminal: Option<(serde_json::Value, serde_json::Value, u64)>,
    ) {
        let (kind, recurrence) = match self.jobs.get(job_id) {
            Some(job) => match job.watches.iter().find(|w| w.watch_id == watch_id) {
                Some(w) => {
                    let kind = match &w.condition {
                        crate::watches::Condition::Probe { .. } => "ready".to_string(),
                        c => c.kind_name().to_string(),
                    };
                    (kind, w.recurrence)
                }
                None => return,
            },
            None => return,
        };
        let mut extra = serde_json::json!({
            "watch_id": watch_id,
            "kind": kind,
            "count": count,
        });
        if let Some(excerpt) = excerpt {
            extra.as_object_mut().expect("object").insert(
                "excerpt".to_string(),
                serde_json::json!(excerpt_of(excerpt.as_bytes(), EVENT_EXCERPT_BYTES)),
            );
        }
        if let Some(stream) = stream {
            extra
                .as_object_mut()
                .expect("object")
                .insert("stream".to_string(), serde_json::json!(stream.name()));
        }
        if let Some((outcome, cleanup, duration_ms)) = terminal {
            extra.as_object_mut().expect("object").insert(
                "terminal".to_string(),
                serde_json::json!({ "outcome": outcome, "cleanup": cleanup, "duration_ms": duration_ms }),
            );
        }
        self.emit(job_id, "watch_triggered", extra);
        if recurrence == crate::watches::Recurrence::Once
            && let Some(job) = self.jobs.get_mut(job_id)
        {
            job.watches.retain(|w| w.watch_id != watch_id);
        }
    }

    pub(super) fn handle_probe_done(
        &mut self,
        job_id: &str,
        watch_id: &str,
        run_id: u64,
        outcome: ProbeOutcome,
    ) {
        let (recurrence, notified, ever_ready) = match self.jobs.get(job_id) {
            Some(job) => match job.watches.iter().find(|w| w.watch_id == watch_id) {
                Some(w) if w.probe_running && w.probe_run_id == run_id => {
                    (w.recurrence, w.probe_notified_ready, w.probe_ever_ready)
                }
                _ => return,
            },
            None => return,
        };
        if let Some(job) = self.jobs.get_mut(job_id)
            && let Some(w) = job.watches.iter_mut().find(|w| w.watch_id == watch_id)
        {
            w.probe_running = false;
            w.probe_next_at =
                Instant::now() + Duration::from_millis(crate::protocol::PROBE_POLL_MS);
        }
        if outcome.ready {
            if !notified {
                if let Some(job) = self.jobs.get_mut(job_id)
                    && let Some(w) = job.watches.iter_mut().find(|w| w.watch_id == watch_id)
                {
                    w.probe_ever_ready = true;
                }
                self.fire_watch(job_id, watch_id, 1, None, None, None);
            } else if let Some(job) = self.jobs.get_mut(job_id)
                && let Some(w) = job.watches.iter_mut().find(|w| w.watch_id == watch_id)
            {
                w.probe_notified_ready = true;
                w.probe_ever_ready = true;
            }
            if recurrence == crate::watches::Recurrence::Recurring
                && let Some(job) = self.jobs.get_mut(job_id)
                && let Some(w) = job.watches.iter_mut().find(|w| w.watch_id == watch_id)
            {
                w.probe_notified_ready = true;
                w.probe_ever_ready = true;
            }
        } else {
            if let Some(job) = self.jobs.get_mut(job_id)
                && let Some(w) = job.watches.iter_mut().find(|w| w.watch_id == watch_id)
            {
                w.probe_notified_ready = false;
            }
            if outcome.reason.as_deref() == Some("redirect") {
                self.emit(
                    job_id,
                    "watch_error",
                    serde_json::json!({
                        "watch_id": watch_id,
                        "code": "redirect_refused",
                        "message": outcome.diagnostic.clone().unwrap_or_else(|| "redirect not followed".to_string()),
                    }),
                );
            }
            if outcome.reason.as_deref() == Some("deadline") && !ever_ready {
                // Never became ready within deadline_ms: this must not end
                // silently (an agent yielded on readiness would wait
                // forever). Emit probe_timeout and remove the watch,
                // for both recurrences.
                self.emit(
                    job_id,
                    "watch_error",
                    serde_json::json!({
                        "watch_id": watch_id,
                        "code": "probe_timeout",
                        "message": outcome.diagnostic.clone().unwrap_or_else(|| {
                            "probe reached deadline_ms without becoming ready".to_string()
                        }),
                    }),
                );
                if let Some(job) = self.jobs.get_mut(job_id) {
                    job.watches.retain(|w| w.watch_id != watch_id);
                }
            } else if recurrence == crate::watches::Recurrence::Once
                && let Some(job) = self.jobs.get_mut(job_id)
            {
                job.watches.retain(|w| w.watch_id != watch_id);
            }
        }
    }

    pub(super) fn tick(&mut self, _rx: &Receiver<Msg>) {
        let now = Instant::now();
        let mut finalize_ids: Vec<String> = Vec::new();
        let mut probe_spawns: Vec<(String, String, u64, crate::watches::ProbeKind)> = Vec::new();
        let mut elapsed_fires: Vec<(String, String)> = Vec::new();
        let mut inactivity_fires: Vec<(String, String)> = Vec::new();
        let mut file_fires: Vec<(String, String)> = Vec::new();
        let mut watch_error_emits: Vec<(String, String, String)> = Vec::new();

        for job in self.jobs.values_mut() {
            // Timeout.
            if job.is_running()
                && job.stop_reason.is_none()
                && job.timeout_at.map(|d| now >= d).unwrap_or(false)
            {
                job.stop_reason = Some(StopReason::Timeout);
                job.stop_deadline = Some(now + Duration::from_millis(DEFAULT_STOP_GRACE_MS));
                if let Some(control) = job.control.as_mut() {
                    control.terminate();
                }
            }
            // Stop escalation.
            if job.is_running()
                && !job.stop_killed
                && job.stop_deadline.map(|d| now >= d).unwrap_or(false)
            {
                job.stop_killed = true;
                if let Some(control) = job.control.as_mut() {
                    control.kill();
                }
            }
            // Drain + cleanup progression for physically exited jobs.
            if job.physical_exit.is_some() && !job.is_exited() {
                let exited_at = job.exited_at.unwrap_or(now);
                // Let the platform propagate output EOF (e.g. closing a
                // ConPTY) shortly after leader exit, before the drain
                // timeout would otherwise strand readers.
                if !job.leader_exit_notified
                    && now.duration_since(exited_at) >= Duration::from_millis(250)
                {
                    job.leader_exit_notified = true;
                    if let Some(control) = job.control.as_mut() {
                        control.on_leader_exit();
                    }
                }
                let drained = job.readers_done.len() >= job.readers_total
                    || now.duration_since(exited_at) >= Duration::from_millis(1000);
                if drained {
                    match job.cleanup_stage {
                        CleanupStage::Unchecked => {
                            let gone = job
                                .control
                                .as_ref()
                                .map(|c| c.is_group_gone())
                                .unwrap_or(true);
                            if gone {
                                finalize_ids.push(job.job_id.clone());
                            } else {
                                if let Some(control) = job.control.as_mut() {
                                    control.terminate();
                                }
                                job.cleanup_stage = CleanupStage::TermSent;
                                job.cleanup_deadline = Some(now + Duration::from_millis(500));
                            }
                        }
                        CleanupStage::TermSent => {
                            if job.cleanup_deadline.map(|d| now >= d).unwrap_or(false) {
                                let gone = job
                                    .control
                                    .as_ref()
                                    .map(|c| c.is_group_gone())
                                    .unwrap_or(true);
                                if gone {
                                    finalize_ids.push(job.job_id.clone());
                                } else {
                                    if let Some(control) = job.control.as_mut() {
                                        control.kill();
                                    }
                                    job.cleanup_stage = CleanupStage::KillSent;
                                    job.cleanup_deadline = Some(now + Duration::from_millis(1000));
                                }
                            }
                        }
                        CleanupStage::KillSent => {
                            if job.cleanup_deadline.map(|d| now >= d).unwrap_or(false) {
                                finalize_ids.push(job.job_id.clone());
                            }
                        }
                    }
                }
            }
            if job.is_exited() {
                continue;
            }
            // Watches.
            for watch in job.watches.iter_mut() {
                match &watch.condition {
                    crate::watches::Condition::Elapsed { duration_ms } => {
                        if watch.elapsed_deadline.map(|d| now >= d).unwrap_or(false) {
                            elapsed_fires.push((job.job_id.clone(), watch.watch_id.clone()));
                            if watch.recurrence == crate::watches::Recurrence::Recurring {
                                watch.elapsed_deadline =
                                    Some(now + Duration::from_millis(*duration_ms));
                            } else {
                                watch.elapsed_deadline = None;
                            }
                        }
                    }
                    crate::watches::Condition::Inactivity { duration_ms } => {
                        let base = job.last_output_at;
                        let deadline = base + Duration::from_millis(*duration_ms);
                        if now >= deadline {
                            inactivity_fires.push((job.job_id.clone(), watch.watch_id.clone()));
                            // Rearm from fire time (recurring) or disarm (once
                            // removal happens in fire_watch).
                            watch.inactivity_deadline =
                                Some(now + Duration::from_millis(*duration_ms));
                            let job_id_clone = job.job_id.clone();
                            let _ = job_id_clone;
                        }
                    }
                    crate::watches::Condition::Probe { kind } => {
                        if !watch.probe_running && now >= watch.probe_next_at {
                            watch.probe_running = true;
                            watch.probe_run_id += 1;
                            probe_spawns.push((
                                job.job_id.clone(),
                                watch.watch_id.clone(),
                                watch.probe_run_id,
                                kind.clone(),
                            ));
                        }
                    }
                    crate::watches::Condition::File { path, change }
                        if now >= watch.next_file_poll =>
                    {
                        watch.next_file_poll =
                            now + Duration::from_millis(crate::protocol::FILE_POLL_MS);
                        let current = safe_stat(path);
                        match watch.file_baseline {
                            None => {
                                watch.file_baseline = Some(current);
                                if *change == FileChange::Created && current.exists {
                                    file_fires.push((job.job_id.clone(), watch.watch_id.clone()));
                                }
                            }
                            Some(baseline) => {
                                let fire = match change {
                                    FileChange::Created => !baseline.exists && current.exists,
                                    FileChange::Modified => {
                                        current.exists
                                            && (current.mtime_ms != baseline.mtime_ms
                                                || current.size != baseline.size)
                                    }
                                };
                                if fire {
                                    watch.file_baseline = Some(current);
                                    file_fires.push((job.job_id.clone(), watch.watch_id.clone()));
                                } else if *change == FileChange::Created {
                                    watch.file_baseline = Some(current);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            // Inactivity deadlines are recomputed from last_output_at each
            // tick; the stored deadline is only informational for the
            // initial arm. (Handled above via base+duration.)
            let _ = &mut watch_error_emits;
        }

        for jid in &finalize_ids {
            self.finalize_job(jid);
        }
        for (jid, wid) in elapsed_fires {
            self.fire_watch(&jid, &wid, 1, None, None, None);
        }
        for (jid, wid) in inactivity_fires {
            self.fire_watch(&jid, &wid, 1, None, None, None);
            // Recurring rearm: last_output_at-based check would immediately
            // refire, so bump the job's last_output_at baseline to now.
            if let Some(job) = self.jobs.get_mut(&jid) {
                let recurring = job
                    .watches
                    .iter()
                    .find(|w| w.watch_id == wid)
                    .map(|w| w.recurrence == crate::watches::Recurrence::Recurring)
                    .unwrap_or(false);
                if recurring {
                    job.last_output_at = Instant::now();
                }
            }
        }
        for (jid, wid) in file_fires {
            self.fire_watch(&jid, &wid, 1, None, None, None);
        }
        for (jid, wid, run_id, kind) in probe_spawns {
            self.spawn_probe(jid, wid, run_id, kind);
        }
    }

    pub(super) fn spawn_probe(
        &self,
        job_id: String,
        watch_id: String,
        run_id: u64,
        kind: crate::watches::ProbeKind,
    ) {
        let tx = self.msg_tx.clone();
        std::thread::spawn(move || {
            let outcome = crate::watches::run_probe(&kind);
            let _ = tx.send(Msg::ProbeDone {
                job_id,
                watch_id,
                run_id,
                outcome,
            });
        });
    }

    pub(super) fn finalize_job(&mut self, job_id: &str) {
        let (outcome, cleanup_val, duration_ms, ended_at_ms, final_excerpt) = {
            let Some(job) = self.jobs.get(job_id) else {
                return;
            };
            let status = job.physical_exit.clone().unwrap_or(crate::os::ExitStatus {
                code: None,
                signal: None,
            });
            let outcome = compute_outcome(job.stop_reason, job.timeout_ms, &status);
            let gone = job
                .control
                .as_ref()
                .map(|c| c.is_group_gone())
                .unwrap_or(true);
            // Cleanup is complete only when the containment group is empty
            // AND no output reader is still blocked: a reader that has not
            // reached EOF after the drain window means some process —
            // typically a setsid() escapee outside the group — still holds
            // the stream open. Fully detached escapees that close their
            // inherited streams are undetectable (see containment_note).
            let streams_held_open = job.readers_done.len() < job.readers_total;
            let cleanup_val = if gone && !streams_held_open {
                serde_json::json!({ "status": "complete" })
            } else if gone {
                serde_json::json!({
                    "status": "incomplete",
                    "diagnostic": "output stream still held open by a descendant outside the process group after forced termination",
                })
            } else {
                serde_json::json!({
                    "status": "incomplete",
                    "diagnostic": "descendants remained in the containment unit after forced termination",
                })
            };
            let ended = now_ms();
            let duration = ended.saturating_sub(job.started_at_ms);
            let excerpt_source = job
                .storage
                .store(StreamId::Merged)
                .map(|s| (s.retained_from, s.written))
                .unwrap_or((0, 0));
            let excerpt_bytes = job
                .storage
                .window(
                    StreamId::Merged,
                    excerpt_source.1.saturating_sub(2048),
                    excerpt_source.1,
                )
                .unwrap_or_default();
            (
                outcome,
                cleanup_val,
                duration,
                ended,
                excerpt_of(&excerpt_bytes, EVENT_EXCERPT_BYTES),
            )
        };
        let disposing;
        let terminal_watch_ids: Vec<String>;
        {
            let Some(job) = self.jobs.get_mut(job_id) else {
                return;
            };
            job.outcome = Some(outcome.clone());
            job.cleanup = Some(cleanup_val.clone());
            job.ended_at_ms = Some(ended_at_ms);
            job.duration_ms = Some(duration_ms);
            disposing = job.disposing;
            terminal_watch_ids = job
                .watches
                .iter()
                .filter(|w| matches!(w.condition, crate::watches::Condition::Terminal))
                .map(|w| w.watch_id.clone())
                .collect();
            // All other watches are cancelled at finalization.
            job.watches
                .retain(|w| matches!(w.condition, crate::watches::Condition::Terminal));
        }
        let mut exited_extra = serde_json::json!({
            "outcome": outcome,
            "cleanup": cleanup_val,
            "duration_ms": duration_ms,
        });
        if !final_excerpt.is_empty() {
            exited_extra.as_object_mut().expect("object").insert(
                "final_excerpt".to_string(),
                serde_json::json!(final_excerpt),
            );
        }
        self.emit(job_id, "exited", exited_extra);
        for wid in &terminal_watch_ids {
            self.fire_watch(
                job_id,
                wid,
                1,
                None,
                None,
                Some((outcome.clone(), cleanup_val.clone(), duration_ms)),
            );
        }
        // Terminal watches (once) removed by fire; clear any leftovers.
        if let Some(job) = self.jobs.get_mut(job_id) {
            job.watches.clear();
        }
        if disposing {
            self.purge_job(job_id);
            return;
        }
        self.enforce_retained_cap();
    }

    pub(super) fn purge_job(&mut self, job_id: &str) {
        if let Some(mut job) = self.jobs.remove(job_id) {
            job.storage.cleanup();
        }
        self.order.retain(|id| id != job_id);
    }

    pub(super) fn enforce_retained_cap(&mut self) {
        loop {
            let exited: Vec<String> = self
                .order
                .iter()
                .filter(|id| self.jobs.get(*id).map(|j| j.is_exited()).unwrap_or(false))
                .cloned()
                .collect();
            if exited.len() <= RETAINED_JOBS_PER_SESSION {
                return;
            }
            let oldest = exited.first().cloned();
            match oldest {
                Some(id) => self.purge_job(&id),
                None => return,
            }
        }
    }
}

fn compute_outcome(
    stop_reason: Option<StopReason>,
    timeout_ms: Option<u64>,
    status: &crate::os::ExitStatus,
) -> serde_json::Value {
    if let Some(reason) = stop_reason {
        return match reason {
            StopReason::Requested => {
                serde_json::json!({ "kind": "stopped", "reason": "requested" })
            }
            StopReason::HubShutdown => {
                serde_json::json!({ "kind": "stopped", "reason": "hub_shutdown" })
            }
            StopReason::Timeout => serde_json::json!({
                "kind": "timeout",
                "timeout_ms": timeout_ms.unwrap_or(0),
            }),
        };
    }
    match (&status.signal, status.code) {
        (Some(signal), _) => serde_json::json!({
            "kind": "failure", "termination": "signal", "signal": signal,
        }),
        (None, Some(0)) => serde_json::json!({ "kind": "success", "exit_code": 0 }),
        (None, Some(code)) => serde_json::json!({
            "kind": "failure", "termination": "exit_code", "exit_code": code,
        }),
        (None, None) => serde_json::json!({
            "kind": "failure", "termination": "exit_code", "exit_code": -1,
            "diagnostic": "exit status unavailable",
        }),
    }
}

pub(super) fn transporting_terminal(job: &Job) -> (serde_json::Value, serde_json::Value, u64) {
    (
        job.outcome.clone().unwrap_or(
            serde_json::json!({ "kind": "failure", "termination": "exit_code", "exit_code": -1 }),
        ),
        job.cleanup
            .clone()
            .unwrap_or_else(|| serde_json::json!({ "status": "complete" })),
        job.duration_ms.unwrap_or(0),
    )
}

fn safe_stat(path: &str) -> crate::watches::FileState {
    stat_file(path)
}

pub(super) fn eval_screen_match(
    condition: &crate::watches::Condition,
    text: &str,
) -> Option<(usize, Option<String>)> {
    let crate::watches::Condition::Screen {
        query,
        pattern,
        regex,
    } = condition
    else {
        return None;
    };
    let bytes = text.as_bytes();
    let mut count = 0usize;
    let mut first: Option<String> = None;
    if *pattern {
        if let Some(re) = regex {
            for m in re.find_iter(bytes) {
                count += 1;
                if first.is_none() {
                    first = Some(excerpt_of(m.as_bytes(), EVENT_EXCERPT_BYTES));
                }
            }
        }
    } else {
        let finder = memchr::memmem::Finder::new(query.as_bytes());
        for start in finder.find_iter(bytes) {
            count += 1;
            if first.is_none() {
                first = Some(excerpt_of(
                    &bytes[start..start + query.len()],
                    EVENT_EXCERPT_BYTES,
                ));
            }
        }
    }
    (count > 0).then_some((count, first))
}
