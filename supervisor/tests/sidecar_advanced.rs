#![cfg(unix)]

mod common;
use common::*;
use std::time::{Duration, Instant};

#[test]
fn pty_menu_keys_ctrl_c_and_snapshot() {
    let fixture = write_fixture(
        "pty-menu",
        r#"#!/usr/bin/env python3
import sys, termios, tty
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
tty.setraw(fd)
def out(s):
    sys.stdout.write(s); sys.stdout.flush()
out("1. Apple\r\n2. Banana\r\n3. Cherry\r\n")
cur = 0
while True:
    ch = sys.stdin.read(1)
    if ch == "\x03":
        break
    if ch == "\x1b":
        seq = sys.stdin.read(2)
        if seq == "[B":
            cur = min(2, cur + 1)
        elif seq == "[A":
            cur = max(0, cur - 1)
        out(f"\x1b[HSEL {cur + 1}\r\n")
    elif ch == "\r":
        out(f"\x1b[HCHOSEN {cur + 1}\r\n")
termios.tcsetattr(fd, termios.TCSADRAIN, old)
sys.exit(7)
"#,
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({
            "command": fixture.to_string_lossy(), "args": [],
            "mode": "pty", "cols": 40, "rows": 10
        }))
        .expect("launch pty");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    // Wait until the menu is on screen.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let snap = sc
            .request("snapshot", serde_json::json!({ "job_id": job_id }))
            .expect("snapshot");
        let text = snap
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if text.contains("1. Apple") && text.contains("3. Cherry") {
            break;
        }
        assert!(Instant::now() < deadline, "menu never rendered: {text:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    for key in ["Down", "Enter"] {
        let sent = sc
            .request(
                "send_input",
                serde_json::json!({ "job_id": job_id, "kind": "key", "keys": [key] }),
            )
            .expect("send key");
        assert_eq!(
            sent.get("status").and_then(|v| v.as_str()),
            Some("ok"),
            "key {key}"
        );
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let snap = sc
            .request("snapshot", serde_json::json!({ "job_id": job_id }))
            .expect("snapshot");
        let text = snap
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if text.contains("CHOSEN 2") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "CHOSEN 2 never appeared: {text:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    // Unsupported key fails cleanly.
    let bad = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "key", "keys": ["F1"] }),
        )
        .expect("soft status");
    assert_eq!(
        bad.get("status").and_then(|v| v.as_str()),
        Some("unsupported")
    );
    let ctrl = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "key", "keys": ["Ctrl+C"] }),
        )
        .expect("ctrl+c");
    assert_eq!(ctrl.get("status").and_then(|v| v.as_str()), Some("ok"));
    let exited = sc.wait_exited(&job_id);
    let outcome = exited.get("outcome").cloned().expect("outcome");
    assert_eq!(
        outcome.get("kind").and_then(|v| v.as_str()),
        Some("failure")
    );
    assert_eq!(outcome.get("exit_code").and_then(|v| v.as_i64()), Some(7));
    sc.shutdown_wait();
}

#[test]
fn watches_output_elapsed_inactivity_file_terminal() {
    let mut sc = Sidecar::spawn();
    // Output watch (recurring) on a ticking job.
    let ticker = write_fixture(
        "ticker",
        "#!/bin/sh\ni=0\nwhile [ $i -lt 40 ]; do echo tick-$i; i=$((i+1)); sleep 0.05; done\n",
    );
    let launched = sc
        .launch(serde_json::json!({ "command": ticker.to_string_lossy(), "args": [] }))
        .expect("launch ticker");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let added = sc
        .request(
            "watch_add",
            serde_json::json!({
                "job_id": job_id,
                "watch": { "condition": { "kind": "output", "query": "tick-", "stream": "stdout" }, "recurrence": "recurring" }
            }),
        )
        .expect("watch_add");
    let watch_id = added
        .get("watch_id")
        .and_then(|v| v.as_str())
        .expect("watch_id")
        .to_string();
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("watch_id").and_then(|v| v.as_str()) == Some(watch_id.as_str())
        },
        Duration::from_secs(10),
    );
    // Elapsed + inactivity on the same job (inactivity fires after output
    // pauses; ticker runs ~2s so elapsed is the deterministic one first).
    sc.request(
        "watch_add",
        serde_json::json!({ "job_id": job_id, "watch": { "condition": { "kind": "elapsed", "duration_ms": 150 } } }),
    )
    .expect("elapsed watch");
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("elapsed")
        },
        Duration::from_secs(10),
    );
    // File watch: created.
    let dir = unique_temp("filewatch");
    let target = dir.join("ready.txt");
    sc.request(
        "watch_add",
        serde_json::json!({
            "job_id": job_id,
            "watch": { "condition": { "kind": "file", "path": target.to_string_lossy(), "change": "created" } }
        }),
    )
    .expect("file watch");
    std::fs::write(&target, b"ready").expect("create watched file");
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("file")
        },
        Duration::from_secs(10),
    );
    // Terminal watch registered after exit fires immediately.
    sc.wait_exited(&job_id);
    let term_watch = sc
        .request(
            "watch_add",
            serde_json::json!({ "job_id": job_id, "watch": { "condition": { "kind": "terminal" } } }),
        )
        .expect("terminal watch");
    let term_id = term_watch
        .get("watch_id")
        .and_then(|v| v.as_str())
        .expect("term watch id")
        .to_string();
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("watch_id").and_then(|v| v.as_str()) == Some(term_id.as_str())
        },
        Duration::from_secs(5),
    );
    // Inactivity on a quiet sleep job.
    let launched2 = sc
        .launch(serde_json::json!({ "command": "sleep", "args": ["30"] }))
        .expect("sleep");
    let job2 = launched2
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job2")
        .to_string();
    sc.request(
        "watch_add",
        serde_json::json!({ "job_id": job2, "watch": { "condition": { "kind": "inactivity", "duration_ms": 200 } } }),
    )
    .expect("inactivity watch");
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("inactivity")
        },
        Duration::from_secs(10),
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": job2, "grace_ms": 300 }),
    );
    sc.wait_exited(&job2);
    sc.shutdown_wait();
}

fn free_loopback_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port()
}

#[test]
fn watches_http_ready_redirect_and_nonloopback() {
    let mut sc = Sidecar::spawn();
    // Non-loopback refused at registration.
    let launched = sc
        .launch(serde_json::json!({ "command": "sleep", "args": ["30"] }))
        .expect("sleep");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let err = sc
        .request(
            "watch_add",
            serde_json::json!({
                "job_id": job_id,
                "watch": { "condition": { "kind": "http", "url": "http://8.8.8.8/", "deadline_ms": 1000 } }
            }),
        )
        .expect_err("non-loopback must be refused");
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("non_loopback_target")
    );

    // Real loopback HTTP server (raw socket to avoid Python HTTPServer's
    // getfqdn/mDNS stalls on macOS) + readiness watch.
    let ok_port = free_loopback_port();
    let server = write_fixture(
        "http-ok",
        r#"#!/usr/bin/env python3
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(16)
sys.stderr.write("listening\n")
sys.stderr.flush()
resp = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
while True:
    c, _ = s.accept()
    try:
        c.recv(4096)
        c.sendall(resp)
    except OSError:
        pass
    finally:
        c.close()
"#,
    );
    let launched = sc
        .launch(serde_json::json!({
            "command": server.to_string_lossy(),
            "args": [ok_port.to_string()]
        }))
        .expect("launch http server");
    let server_job = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("server job")
        .to_string();
    let ok_url = format!("http://127.0.0.1:{ok_port}/health");
    sc.request(
        "watch_add",
        serde_json::json!({
            "job_id": server_job,
            "watch": { "condition": { "kind": "http", "url": ok_url, "deadline_ms": 10000 } }
        }),
    )
    .expect("http watch");
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("ready")
        },
        Duration::from_secs(15),
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": server_job, "grace_ms": 200 }),
    );

    // Redirecting server: watch_error redirect_refused, redirect not followed.
    let redir_port = free_loopback_port();
    let redirector = write_fixture(
        "http-redirect",
        r#"#!/usr/bin/env python3
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(16)
sys.stderr.write("listening\n")
sys.stderr.flush()
resp = (
    f"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/landing\r\n"
    "Connection: close\r\n\r\n"
).encode()
while True:
    c, _ = s.accept()
    try:
        c.recv(4096)
        c.sendall(resp)
    except OSError:
        pass
    finally:
        c.close()
"#,
    );
    let launched = sc
        .launch(serde_json::json!({
            "command": redirector.to_string_lossy(),
            "args": [redir_port.to_string()]
        }))
        .expect("launch redirector");
    let redir_job = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("redir job")
        .to_string();
    let redir_url = format!("http://127.0.0.1:{redir_port}/");
    sc.request(
        "watch_add",
        serde_json::json!({
            "job_id": redir_job,
            "watch": { "condition": { "kind": "http", "url": redir_url, "deadline_ms": 10000 } }
        }),
    )
    .expect("redirect watch");
    let err_event = sc.wait_event(
        |e| e.get("event").and_then(|v| v.as_str()) == Some("watch_error"),
        Duration::from_secs(15),
    );
    if err_event.get("code").and_then(|v| v.as_str()) != Some("redirect_refused") {
        let q_err = serde_json::json!({ "job_id": redir_job, "stream": "stderr" });
        let out = sc.request("read", q_err);
        let q_st = serde_json::json!({ "job_id": redir_job });
        let st = sc.request("status", q_st);
        panic!("expected redirect_refused, got {err_event}; stderr={out:?}; status={st:?}");
    }
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": redir_job, "grace_ms": 200 }),
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": job_id, "grace_ms": 200 }),
    );
    sc.shutdown_wait();
}

#[test]
fn adaptive_prompt_dedup_rearm_no_autoanswer() {
    let fixture = write_fixture(
        "prompt",
        r#"#!/usr/bin/env python3
import sys, os, termios, tty, time, select
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
tty.setraw(fd)
def out(s):
    sys.stdout.write(s); sys.stdout.flush()
for round_no in range(2):
    for _ in range(12):
        out("\rOverwrite? [y/N] ")
        time.sleep(0.05)
    r, _, _ = select.select([0], [], [], 2.0)
    if r:
        data = os.read(0, 32)
        out(f"\rGOT:{data.decode(errors='replace')}\r\n")
    else:
        out("\rTIMEOUT\r\n")
termios.tcsetattr(fd, termios.TCSADRAIN, old)
sys.exit(0)
"#,
    );
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [], "mode": "pty", "cols": 60, "rows": 10 }))
        .expect("launch prompt pty");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    let is_prompt = |e: &serde_json::Value| {
        e.get("event").and_then(|v| v.as_str()) == Some("possible_input")
            && e.get("excerpt")
                .and_then(|v| v.as_str())
                .map(|s| s.contains("[y/N]"))
                .unwrap_or(false)
    };
    sc.wait_event(is_prompt, Duration::from_secs(10));
    // Let redraws continue; dedup must hold the burst at exactly one.
    sc.drain_events(Duration::from_millis(900));
    let first_burst = sc.events.iter().filter(|e| is_prompt(e)).count();
    assert_eq!(first_burst, 1, "duplicate redraws must be deduplicated");
    let snap = sc
        .request("snapshot", serde_json::json!({ "job_id": job_id }))
        .expect("snapshot");
    let text = snap
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    assert!(
        !text.contains("GOT:"),
        "sidecar must never auto-answer: {text:?}"
    );
    // Accepted input rearms; the fixture reprints the prompt -> fires again.
    let sent = sc
        .request(
            "send_input",
            serde_json::json!({ "job_id": job_id, "kind": "text", "data": "n" }),
        )
        .expect("send n");
    assert_eq!(sent.get("status").and_then(|v| v.as_str()), Some("ok"));
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        sc.drain_events(Duration::from_millis(200));
        let total = sc.events.iter().filter(|e| is_prompt(e)).count();
        if total >= 2 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "rearm must refire the prompt; events={}",
            sc.events.len()
        );
    }
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": job_id, "grace_ms": 300 }),
    );
    sc.shutdown_wait();
}

#[test]
fn probe_deadline_emits_probe_timeout_and_removes_watch() {
    let mut sc = Sidecar::spawn();
    let launched = sc
        .launch(serde_json::json!({ "command": "sleep", "args": ["30"] }))
        .expect("sleep");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    // once http probe against a closed loopback port: must not end silently.
    let once_watch = sc
        .request(
            "watch_add",
            serde_json::json!({
                "job_id": job_id,
                "watch": { "condition": { "kind": "http", "url": "http://127.0.0.1:18755/never", "deadline_ms": 800 } }
            }),
        )
        .expect("once http watch");
    let once_id = once_watch
        .get("watch_id")
        .and_then(|v| v.as_str())
        .expect("once watch id")
        .to_string();
    let err = sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_error")
                && e.get("watch_id").and_then(|v| v.as_str()) == Some(once_id.as_str())
        },
        Duration::from_secs(15),
    );
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("probe_timeout"),
        "deadline without ready must emit probe_timeout: {err}"
    );
    // recurring tcp probe that never becomes ready: same rule, watch removed.
    let recurring = sc
        .request(
            "watch_add",
            serde_json::json!({
                "job_id": job_id,
                "watch": { "condition": { "kind": "tcp", "host": "127.0.0.1", "port": 18756, "deadline_ms": 800 }, "recurrence": "recurring" }
            }),
        )
        .expect("recurring tcp watch");
    let rec_id = recurring
        .get("watch_id")
        .and_then(|v| v.as_str())
        .expect("recurring watch id")
        .to_string();
    let err = sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_error")
                && e.get("watch_id").and_then(|v| v.as_str()) == Some(rec_id.as_str())
        },
        Duration::from_secs(15),
    );
    assert_eq!(
        err.get("code").and_then(|v| v.as_str()),
        Some("probe_timeout")
    );
    let list = sc
        .request("watch_list", serde_json::json!({ "job_id": job_id }))
        .expect("watch_list");
    let ids: Vec<&str> = list
        .get("watches")
        .and_then(|v| v.as_array())
        .expect("watches")
        .iter()
        .filter_map(|w| w.get("watch_id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        !ids.contains(&once_id.as_str()),
        "once watch removed after probe_timeout: {ids:?}"
    );
    assert!(
        !ids.contains(&rec_id.as_str()),
        "recurring watch removed after probe_timeout: {ids:?}"
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": job_id, "grace_ms": 200 }),
    );
    sc.shutdown_wait();
}

#[test]
fn multiline_anchors_search_output_watch_screen_watch_and_crlf() {
    let mut sc = Sidecar::spawn();
    // Search anchors are line-anchored, not whole-buffer anchored.
    let fixture = write_fixture(
        "anchors",
        "#!/bin/sh\nprintf 'alpha ready\\nbeta line\\nready\\ngamma\\n'\n",
    );
    let launched = sc
        .launch(serde_json::json!({ "command": fixture.to_string_lossy(), "args": [] }))
        .expect("launch anchors");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job")
        .to_string();
    sc.wait_exited(&job_id);
    let count = |sc: &mut Sidecar, query: &str| -> u64 {
        let r = sc
            .request(
                "search",
                serde_json::json!({ "job_id": job_id, "query": query, "match": "pattern", "stream": "stdout" }),
            )
            .expect("search");
        r.get("returned_count")
            .and_then(|v| v.as_u64())
            .expect("count")
    };
    assert_eq!(
        count(&mut sc, "^ready$"),
        1,
        "^ready$ matches only the bare ready line"
    );
    assert_eq!(count(&mut sc, "ready$"), 2, "ready$ matches both line ends");
    assert_eq!(count(&mut sc, "^beta"), 1, "^beta matches line start");

    // Output watch with a line-anchored pattern split across chunks.
    let splitter = write_fixture(
        "anchor-split",
        "#!/usr/bin/env python3\n\
         import sys, time\n\
         sys.stdout.write('rea'); sys.stdout.flush(); time.sleep(0.35)\n\
         sys.stdout.write('dy\\n'); sys.stdout.flush(); time.sleep(0.35)\n\
         sys.stdout.write('ready\\n'); sys.stdout.flush()\n\
         time.sleep(5)\n",
    );
    let launched = sc
        .launch(serde_json::json!({ "command": splitter.to_string_lossy(), "args": [] }))
        .expect("launch splitter");
    let split_job = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("split job")
        .to_string();
    let watch = sc
        .request(
            "watch_add",
            serde_json::json!({
                "job_id": split_job,
                "watch": { "condition": { "kind": "output", "query": "^ready$", "match": "pattern", "stream": "stdout" } }
            }),
        )
        .expect("output anchor watch");
    let watch_id = watch
        .get("watch_id")
        .and_then(|v| v.as_str())
        .expect("watch id")
        .to_string();
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("watch_id").and_then(|v| v.as_str()) == Some(watch_id.as_str())
        },
        Duration::from_secs(10),
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": split_job, "grace_ms": 200 }),
    );

    // PTY: CRLF output watch (ready$ on merged) + screen watch (^ready$).
    let pty_fixture = write_fixture(
        "anchor-pty",
        "#!/usr/bin/env python3\n\
         import sys, termios, tty, time\n\
         tty.setraw(sys.stdin.fileno())\n\
         sys.stdout.write('alpha\\r\\nready\\r\\n'); sys.stdout.flush()\n\
         time.sleep(30)\n",
    );
    let launched = sc
        .launch(serde_json::json!({
            "command": pty_fixture.to_string_lossy(), "args": [],
            "mode": "pty", "cols": 40, "rows": 10
        }))
        .expect("launch anchor pty");
    let pty_job = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("pty job")
        .to_string();
    // Let the lines render before registering watches (screen watch also
    // evaluates the current screen; output watch gets the CRLF bytes
    // re-fed via retained tail on registration, but order is not assumed).
    std::thread::sleep(Duration::from_millis(600));
    sc.request(
        "watch_add",
        serde_json::json!({
            "job_id": pty_job,
            "watch": { "condition": { "kind": "output", "query": "ready$", "match": "pattern", "stream": "merged" } }
        }),
    )
    .expect("pty output watch");
    sc.request(
        "watch_add",
        serde_json::json!({
            "job_id": pty_job,
            "watch": { "condition": { "kind": "screen", "query": "^ready$", "match": "pattern" } }
        }),
    )
    .expect("pty screen watch");
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("screen")
        },
        Duration::from_secs(10),
    );
    sc.wait_event(
        |e| {
            e.get("event").and_then(|v| v.as_str()) == Some("watch_triggered")
                && e.get("kind").and_then(|v| v.as_str()) == Some("output")
        },
        Duration::from_secs(10),
    );
    let _ = sc.request(
        "stop",
        serde_json::json!({ "job_id": pty_job, "grace_ms": 200 }),
    );
    sc.shutdown_wait();
}
