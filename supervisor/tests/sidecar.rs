#![cfg(unix)]

mod common;
use common::*;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn hello_and_eof_clean_shutdown() {
    let mut sc = Sidecar::spawn();
    let hello = sc.request("hello", serde_json::json!({})).expect("hello");
    assert_eq!(hello.get("protocol").and_then(|v| v.as_u64()), Some(1));
    assert!(hello.get("limits").is_some());
    sc.close_stdin();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match sc.child.try_wait() {
            Ok(Some(status)) => {
                assert!(status.success(), "clean EOF exit, got {status}");
                break;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            other => panic!("sidecar did not exit on EOF: {other:?}"),
        }
    }
}

#[test]
fn malformed_line_is_reported_and_server_survives() {
    let mut sc = Sidecar::spawn();
    sc.send_line("this is not json");
    let err = sc
        .recv_line(Duration::from_secs(5))
        .expect("malformed response");
    assert_eq!(
        err.get("error")
            .and_then(|e| e.get("code"))
            .and_then(|v| v.as_str()),
        Some("malformed_request")
    );
    let hello = sc
        .request("hello", serde_json::json!({}))
        .expect("server still alive");
    assert_eq!(hello.get("protocol").and_then(|v| v.as_u64()), Some(1));
    sc.shutdown_wait();
}

#[test]
fn literal_arguments_no_shell_expansion() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({
            "command": "printf",
            "args": ["%s|%s|%s", "$HOME;echo PWNED", "a b  c", "`id` $(id) *"]
        }))
        .expect("launch printf");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job_id")
        .to_string();
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success")
    );
    let out = sc.read_all(&job_id, "stdout");
    assert_eq!(
        out, "$HOME;echo PWNED|a b  c|`id` $(id) *",
        "args must pass verbatim"
    );
    sc.shutdown_wait();
}

#[test]
fn fast_exit_single_terminal_outcome() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "true" }))
        .expect("launch true");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success")
    );
    let status = sc
        .request("status", serde_json::json!({ "job_id": job_id }))
        .expect("status");
    assert_eq!(status.get("state").and_then(|v| v.as_str()), Some("exited"));
    assert_eq!(
        status
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success")
    );
    sc.drain_events(Duration::from_millis(300));
    let exited_count = sc
        .events
        .iter()
        .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("exited"))
        .count();
    assert_eq!(exited_count, 1, "exactly one terminal outcome event");
    sc.shutdown_wait();
}

#[test]
fn input_serialization_eof_and_stale_revision() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "cat" }))
        .expect("launch cat");
    assert!(
        launched.get("containment_note").is_some(),
        "posix containment note present"
    );
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    // Stale revision rejected without sending.
    let stale = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "text", "data": "SHOULD_NOT_APPEAR", "expected_revision": 999 }),
        )
        .expect("send_input stale is a soft status");
    assert_eq!(stale.get("status").and_then(|v| v.as_str()), Some("stale"));
    let ok = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "line", "data": "hello-sidecar" }),
        )
        .expect("send line");
    assert_eq!(ok.get("status").and_then(|v| v.as_str()), Some("ok"));
    // Wait until echo is readable.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let out = sc.read_all(&job_id, "stdout");
        if out.contains("hello-sidecar") {
            assert!(
                !out.contains("SHOULD_NOT_APPEAR"),
                "stale write must not be transmitted"
            );
            break;
        }
        assert!(Instant::now() < deadline, "cat echo timeout; got {out:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    let eof = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "eof" }),
        )
        .expect("eof");
    assert_eq!(eof.get("status").and_then(|v| v.as_str()), Some("ok"));
    let closed = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "text", "data": "late" }),
        )
        .expect("closed status");
    assert_eq!(
        closed.get("status").and_then(|v| v.as_str()),
        Some("closed")
    );
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success")
    );
    sc.shutdown_wait();
}

#[test]
fn stop_kills_descendants() {
    let dir = unique_temp("stop-desc");
    let pidfile = dir.join("grandchild.pid");
    let fixture = write_fixture(
        "stop-desc",
        &format!(
            "#!/bin/sh\nsleep 60 &\necho $! > {}\nwait\n",
            pidfile.display()
        ),
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch fixture");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let deadline = Instant::now() + Duration::from_secs(5);
    let grandchild: i32 = loop {
        if let Ok(text) = std::fs::read_to_string(&pidfile)
            && let Ok(pid) = text.trim().parse::<i32>()
        {
            break pid;
        }
        assert!(Instant::now() < deadline, "pidfile timeout");
        std::thread::sleep(Duration::from_millis(25));
    };
    assert!(pid_alive(grandchild), "grandchild running before stop");
    let stopped = sc
        .request(
            "stop",
            serde_json::json!({ "job_id": job_id, "grace_ms": 300 }),
        )
        .expect("stop");
    assert_eq!(
        stopped.get("state").and_then(|v| v.as_str()),
        Some("stopping")
    );
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("stopped")
    );
    std::thread::sleep(Duration::from_millis(200));
    let alive = pid_alive(grandchild);
    if alive {
        let _ = Command::new("/bin/kill")
            .args(["-9", &grandchild.to_string()])
            .status();
    }
    assert!(!alive, "grandchild sleep must be dead after stop");
    sc.shutdown_wait();
}

#[test]
fn host_eof_tears_down_descendants() {
    let dir = unique_temp("eof-desc");
    let pidfile = dir.join("grandchild.pid");
    let fixture = write_fixture(
        "eof-desc",
        &format!(
            "#!/bin/sh\nsleep 60 &\necho $! > {}\nwait\n",
            pidfile.display()
        ),
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch fixture");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let _ = job_id;
    let deadline = Instant::now() + Duration::from_secs(5);
    let grandchild: i32 = loop {
        if let Ok(text) = std::fs::read_to_string(&pidfile)
            && let Ok(pid) = text.trim().parse::<i32>()
        {
            break pid;
        }
        assert!(Instant::now() < deadline, "pidfile timeout");
        std::thread::sleep(Duration::from_millis(25));
    };
    sc.close_stdin();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match sc.child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            other => panic!("sidecar did not exit on EOF: {other:?}"),
        }
    }
    std::thread::sleep(Duration::from_millis(200));
    let alive = pid_alive(grandchild);
    if alive {
        let _ = Command::new("/bin/kill")
            .args(["-9", &grandchild.to_string()])
            .status();
    }
    assert!(!alive, "grandchild must die when host pipe EOFs");
}

#[test]
fn verbose_output_quota_eviction_reported() {
    let mut sc = Sidecar::spawn();
    let code = "import sys; sys.stdout.write('a' * (12 * 1024 * 1024)); sys.stdout.write('DONE-MARKER'); sys.stdout.flush()";
    let launched = sc
        .launch(serde_json::json!({ "command": "python3", "args": ["-u", "-c", code] }))
        .expect("launch python writer");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success"),
        "verbose job must finish normally: {exited}"
    );
    let status = sc
        .request("status", serde_json::json!({ "job_id": job_id }))
        .expect("status");
    let written = status
        .get("written")
        .and_then(|w| w.get("stdout"))
        .and_then(|v| v.as_u64())
        .expect("written stdout");
    assert!(written >= 12 * 1024 * 1024, "written={written}");
    let head = sc
        .request("read", serde_json::json!({ "job_id": job_id, "stream": "stdout", "offset": 0, "max_bytes": 64 }))
        .expect("read head");
    assert_eq!(head.get("truncated").and_then(|v| v.as_bool()), Some(true));
    let gaps = head.get("gaps").and_then(|v| v.as_array()).expect("gaps");
    assert!(!gaps.is_empty(), "evicted range must be reported: {head}");
    // Head read (no offset) after eviction reports the evicted range
    // starting at 0 and truncated=true.
    let retained_from = status
        .get("retained_from")
        .and_then(|r| r.get("stdout"))
        .and_then(|v| v.as_u64())
        .expect("retained_from");
    let head_default = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_bytes": 64 }),
        )
        .expect("head read");
    assert_eq!(
        head_default.get("truncated").and_then(|v| v.as_bool()),
        Some(true)
    );
    let head_gaps = head_default
        .get("gaps")
        .and_then(|v| v.as_array())
        .expect("head gaps");
    assert!(
        !head_gaps.is_empty(),
        "head read must report evicted gap: {head_default}"
    );
    assert_eq!(head_gaps[0].get("start").and_then(|v| v.as_u64()), Some(0));
    assert_eq!(
        head_gaps[0].get("end").and_then(|v| v.as_u64()),
        Some(retained_from)
    );
    let tail = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "offset": written - 12, "max_bytes": 64 }),
        )
        .expect("read tail");
    let tail_text = tail.get("text").and_then(|v| v.as_str()).unwrap_or("");
    assert!(
        tail_text.contains("DONE-MARKER"),
        "tail readable without stall: {tail_text:?}"
    );
    sc.shutdown_wait();
}

#[test]
fn search_literal_pattern_and_context() {
    let fixture = write_fixture(
        "search",
        "#!/bin/sh\nprintf 'alpha\\nneedle one\\ngamma\\nneedle two\\n'\n",
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    sc.wait_exited(&job_id);
    let found = sc
        .request(
            "search",
            serde_json::json!({ "job_id": job_id, "query": "needle", "stream": "stdout", "context_lines": 1 }),
        )
        .expect("search");
    let matches = found
        .get("matches")
        .and_then(|v| v.as_array())
        .expect("matches");
    assert_eq!(matches.len(), 2, "two literal matches: {found}");
    assert_eq!(
        matches[0]
            .get("before")
            .and_then(|v| v.as_array())
            .map(|a| a.len()),
        Some(1)
    );
    assert_eq!(
        matches[0]
            .get("before")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str()),
        Some("alpha")
    );
    let pattern = sc
        .request(
            "search",
            serde_json::json!({ "job_id": job_id, "query": "nee+dle", "match": "pattern", "stream": "stdout" }),
        )
        .expect("pattern search");
    assert_eq!(
        pattern.get("returned_count").and_then(|v| v.as_u64()),
        Some(2)
    );
    sc.shutdown_wait();
}

#[test]
fn pipe_snapshot_unsupported_and_bad_pty_mode() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "true" }))
        .expect("launch");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    sc.wait_exited(&job_id);
    let err = sc
        .request("snapshot", serde_json::json!({ "job_id": job_id }))
        .expect_err("snapshot on pipe");
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("unsupported_mode")
    );
    let err = sc
        .launch(serde_json::json!({ "command": "true", "mode": "pty", "cols": 999 }))
        .expect_err("bad cols");
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("cols_out_of_range")
    );
    // Pipe launches still work after the failed PTY launch (no fallback state).
    let launched2 = sc
        .launch(serde_json::json!({ "command": "true" }))
        .expect("pipe still works");
    let job2 = launched2
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job2")
        .to_string();
    sc.wait_exited(&job2);
    sc.shutdown_wait();
}

#[test]
fn dispose_job_removes_retained_record() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "true" }))
        .expect("launch");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    sc.wait_exited(&job_id);
    let disposed = sc
        .request("dispose_job", serde_json::json!({ "job_id": job_id }))
        .expect("dispose");
    assert_eq!(
        disposed.get("state").and_then(|v| v.as_str()),
        Some("disposed")
    );
    let err = sc
        .request("status", serde_json::json!({ "job_id": job_id }))
        .expect_err("gone");
    assert_eq!(
        err.get("stage").and_then(|v| v.as_str()),
        Some("unknown_job")
    );
    let err = sc
        .request("dispose_job", serde_json::json!({ "job_id": job_id }))
        .expect_err("dispose unknown");
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("unknown_job")
    );
    sc.shutdown_wait();
}

pub fn pid_alive(pid: i32) -> bool {
    // A zombie is already dead (awaiting reaping by its parent, which
    // in non-reaping PID 1 containers may never come): not a survivor.
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat"))
        && let Some(close) = stat.rfind(')')
        && stat[close + 1..].split_whitespace().next() == Some("Z")
    {
        return false;
    }
    // kill(pid, 0) probe.
    let status = Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(status, Ok(s) if s.success())
}

impl Sidecar {
    pub fn close_stdin(&mut self) {
        drop(self.stdin.take());
    }

    pub fn recv_line(&mut self, timeout: Duration) -> Option<serde_json::Value> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.checked_duration_since(Instant::now())?;
            match self.lines.recv_timeout(remaining) {
                Ok(line) => {
                    if line.is_empty() {
                        continue;
                    }
                    return serde_json::from_str(&line).ok();
                }
                Err(_) => return None,
            }
        }
    }

    pub fn read_all(&mut self, job_id: &str, stream: &str) -> String {
        let result = self
            .request(
                "read",
                serde_json::json!({ "job_id": job_id, "stream": stream, "max_bytes": 1048576 }),
            )
            .expect("read ok");
        result
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    }
}

fn group_pids(pgid: u32) -> Vec<i32> {
    let out = Command::new("/bin/ps")
        .args(["-axo", "pid=,pgid=,stat="])
        .output()
        .expect("ps");
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid: i32 = parts.next()?.parse().ok()?;
            let pgid_field: u32 = parts.next()?.parse().ok()?;
            let state = parts.next().unwrap_or("");
            // Zombies are dead, awaiting reaping; not survivors.
            (!state.starts_with('Z') && pgid_field == pgid).then_some(pid)
        })
        .collect()
}

fn wait_sidecar_exit(sc: &mut Sidecar) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match sc.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            other => panic!("sidecar did not exit: {other:?}"),
        }
    }
}

fn assert_group_empty(leader_pid: u32, context: &str) {
    // Give the kernel a moment to reap killed members.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let survivors = group_pids(leader_pid);
        if survivors.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            for pid in &survivors {
                let _ = Command::new("/bin/kill")
                    .args(["-9", &pid.to_string()])
                    .status();
            }
            panic!("{context}: group {leader_pid} leaked survivors {survivors:?} after teardown");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

const TERM_IGNORING_GROUP: &str = "(trap \"\" TERM HUP; sleep 30) & wait";

#[test]
fn eof_teardown_kills_term_ignoring_group_pipe() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "bash", "args": ["-c", TERM_IGNORING_GROUP] }))
        .expect("launch stubborn group");
    let leader = launched
        .get("pid")
        .and_then(|v| v.as_u64())
        .expect("leader pid") as u32;
    std::thread::sleep(Duration::from_millis(500));
    assert!(!group_pids(leader).is_empty(), "group populated before EOF");
    sc.close_stdin();
    wait_sidecar_exit(&mut sc);
    assert_group_empty(leader, "EOF teardown (pipe)");
}

#[test]
fn shutdown_teardown_kills_term_ignoring_group_pipe() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "bash", "args": ["-c", TERM_IGNORING_GROUP] }))
        .expect("launch stubborn group");
    let leader = launched
        .get("pid")
        .and_then(|v| v.as_u64())
        .expect("leader pid") as u32;
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !group_pids(leader).is_empty(),
        "group populated before shutdown"
    );
    let farewell = sc
        .request("shutdown", serde_json::json!({}))
        .expect("shutdown");
    assert!(farewell.get("farewell").is_some());
    wait_sidecar_exit(&mut sc);
    assert_group_empty(leader, "shutdown teardown (pipe)");
}

#[test]
fn eof_teardown_kills_term_ignoring_group_pty() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({
            "command": "bash", "args": ["-c", TERM_IGNORING_GROUP],
            "mode": "pty", "cols": 80, "rows": 24
        }))
        .expect("launch stubborn pty group");
    let leader = launched
        .get("pid")
        .and_then(|v| v.as_u64())
        .expect("leader pid") as u32;
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        !group_pids(leader).is_empty(),
        "pty group populated before EOF"
    );
    sc.close_stdin();
    wait_sidecar_exit(&mut sc);
    assert_group_empty(leader, "EOF teardown (pty)");
}

#[test]
fn setsid_escapee_holding_stdout_reports_cleanup_incomplete() {
    let dir = unique_temp("setsid-escapee");
    let pidfile = dir.join("escapee.pid");
    let fixture = write_fixture(
        "setsid-escapee",
        &format!(
            "#!/usr/bin/env python3\n\
             import subprocess, sys, time\n\
             child = subprocess.Popen([sys.executable, '-c', 'import os, time; os.setsid(); time.sleep(20)'], stdout=sys.stdout, stderr=sys.stderr)\n\
             open({pidfile:?}, 'w').write(str(child.pid))\n\
             time.sleep(0.3)\n",
            pidfile = pidfile.to_string_lossy().into_owned()
        ),
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch setsid fixture");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success"),
        "leader exits 0: {exited}"
    );
    let cleanup_status = exited
        .get("cleanup")
        .and_then(|c| c.get("status"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Cleanup after asserting: kill the escapee we spawned via the fixture.
    let escapee_pid: Option<i32> = std::fs::read_to_string(&pidfile)
        .ok()
        .and_then(|t| t.trim().parse::<i32>().ok());
    if let Some(pid) = escapee_pid {
        let _ = Command::new("/bin/kill")
            .args(["-9", &pid.to_string()])
            .status();
    }
    assert_eq!(
        cleanup_status, "incomplete",
        "escapee holding stdout must report cleanup incomplete: {exited}"
    );
    sc.shutdown_wait();
}

#[test]
fn read_truncated_flag_on_caps() {
    let fixture = write_fixture(
        "readcaps",
        "#!/bin/sh\nprintf 'alpha ready\\nbeta line\\nready\\ngamma\\n'\n",
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    sc.wait_exited(&job_id);
    // max_bytes cut => truncated=true.
    let cut = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_bytes": 5 }),
        )
        .expect("read cut");
    assert_eq!(cut.get("truncated").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(cut.get("text").and_then(|v| v.as_str()), Some("alpha"));
    assert_eq!(cut.get("end").and_then(|v| v.as_u64()), Some(5));
    // max_lines cut => truncated=true.
    let lines = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_lines": 1 }),
        )
        .expect("read lines");
    assert_eq!(lines.get("truncated").and_then(|v| v.as_bool()), Some(true));
    // Full read => truncated=false.
    let full = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_bytes": 1048576 }),
        )
        .expect("read full");
    assert_eq!(full.get("truncated").and_then(|v| v.as_bool()), Some(false));
    sc.shutdown_wait();
}

#[test]
fn configured_quotas_enforced_job_and_session() {
    // --- small per-job quota ---
    let mut sc = Sidecar::spawn_with_env(&[
        ("PI_RELAY_SUPERVISOR_HOT_BYTES_PER_JOB", "16384"),
        ("PI_RELAY_SUPERVISOR_JOB_BYTES", "65536"),
        ("PI_RELAY_SUPERVISOR_SESSION_BYTES", "1048576"),
    ]);
    let hello = sc.request("hello", serde_json::json!({})).expect("hello");
    let limits = hello.get("limits").expect("limits");
    assert_eq!(
        limits.get("hot_bytes_per_job").and_then(|v| v.as_u64()),
        Some(16384)
    );
    assert_eq!(
        limits.get("job_bytes").and_then(|v| v.as_u64()),
        Some(65536)
    );
    assert_eq!(
        limits.get("session_bytes").and_then(|v| v.as_u64()),
        Some(1048576)
    );
    let code = "import sys; sys.stdout.write('a' * (200 * 1024)); sys.stdout.write('DONE-MARKER'); sys.stdout.flush()";
    let launched = sc
        .launch(serde_json::json!({ "command": "python3", "args": ["-u", "-c", code] }))
        .expect("launch writer");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let exited = sc.wait_exited(&job_id);
    assert_eq!(
        exited
            .get("outcome")
            .and_then(|o| o.get("kind"))
            .and_then(|v| v.as_str()),
        Some("success")
    );
    let status = sc
        .request("status", serde_json::json!({ "job_id": job_id.clone() }))
        .expect("status");
    let written: u64 = status
        .get("written")
        .and_then(|w| w.get("stdout"))
        .and_then(|v| v.as_u64())
        .expect("written");
    assert!(written >= 200 * 1024);
    let retained_total = sum_retained(&status);
    assert!(
        retained_total <= 65536,
        "job quota enforced: retained={retained_total}"
    );
    let head = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_bytes": 32 }),
        )
        .expect("head read");
    assert_eq!(head.get("truncated").and_then(|v| v.as_bool()), Some(true));
    let gaps = head.get("gaps").and_then(|v| v.as_array()).expect("gaps");
    assert_eq!(
        gaps.first()
            .and_then(|g| g.get("start"))
            .and_then(|v| v.as_u64()),
        Some(0)
    );
    let tail = sc
        .request("read", serde_json::json!({ "job_id": job_id, "stream": "stdout", "offset": written - 16, "max_bytes": 64 }))
        .expect("tail read");
    assert!(
        tail.get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .contains("DONE-MARKER")
    );
    sc.shutdown_wait();

    // --- session quota across two jobs ---
    let mut sc = Sidecar::spawn_with_env(&[
        ("PI_RELAY_SUPERVISOR_HOT_BYTES_PER_JOB", "16384"),
        ("PI_RELAY_SUPERVISOR_JOB_BYTES", "131072"),
        ("PI_RELAY_SUPERVISOR_SESSION_BYTES", "131072"),
    ]);
    let hello = sc.request("hello", serde_json::json!({})).expect("hello2");
    assert_eq!(
        hello
            .get("limits")
            .and_then(|l| l.get("session_bytes"))
            .and_then(|v| v.as_u64()),
        Some(131072)
    );
    let mut job_ids = Vec::new();
    for ch in ['a', 'b'] {
        let code = format!(
            "import sys; sys.stdout.write('{ch}' * (100 * 1024)); sys.stdout.write('DONE-{ch}'); sys.stdout.flush()"
        );
        let launched = sc
            .launch(serde_json::json!({ "command": "python3", "args": ["-u", "-c", code] }))
            .expect("launch session writer");
        job_ids.push(
            launched
                .get("job_id")
                .and_then(|v| v.as_str())
                .expect("job")
                .to_string(),
        );
    }
    for job_id in &job_ids {
        let exited = sc.wait_exited(job_id);
        assert_eq!(
            exited
                .get("outcome")
                .and_then(|o| o.get("kind"))
                .and_then(|v| v.as_str()),
            Some("success")
        );
    }
    let mut total_retained = 0u64;
    let mut any_evicted = false;
    for job_id in &job_ids {
        let status = sc
            .request("status", serde_json::json!({ "job_id": job_id }))
            .expect("status");
        total_retained += sum_retained(&status);
        let rf = status
            .get("retained_from")
            .and_then(|r| r.get("stdout"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if rf > 0 {
            any_evicted = true;
        }
        let written = status
            .get("written")
            .and_then(|w| w.get("stdout"))
            .and_then(|v| v.as_u64())
            .expect("written");
        assert!(written >= 100 * 1024, "both jobs wrote fully: {written}");
    }
    assert!(
        total_retained <= 131072,
        "session quota enforced across jobs: retained={total_retained}"
    );
    assert!(any_evicted, "session eviction must have occurred somewhere");
    sc.shutdown_wait();
}

fn sum_retained(status: &serde_json::Value) -> u64 {
    let mut total = 0u64;
    if let (Some(written), Some(retained)) = (status.get("written"), status.get("retained_from"))
        && let Some(w) = written.as_object()
    {
        for (stream, written_v) in w {
            let w = written_v.as_u64().unwrap_or(0);
            let r = retained.get(stream).and_then(|v| v.as_u64()).unwrap_or(0);
            total += w.saturating_sub(r);
        }
    }
    total
}
