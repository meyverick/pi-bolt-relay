//! Windows-only integration tests against the real sidecar binary.
//!
//! Covers the relay-rust-sidecar scenario "Windows child cannot escape
//! its Job Object on launch" (grandchild containment on stop and on
//! control-pipe EOF), literal argument passing, and the UTF-16
//! environment round-trip. These tests are written to run unmodified on
//! a Windows CI host; they are compile-checked from other platforms via
//! `cargo clippy --target x86_64-pc-windows-msvc`.

#![cfg(windows)]

mod common;
use common::*;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    TerminateProcess, WaitForSingleObject,
};

impl Sidecar {
    pub fn close_stdin(&mut self) {
        drop(self.stdin.take());
    }
}

const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;

/// True while `pid` exists and has not exited. A terminated process is
/// detected via the wait handle (not merely exit code 259), so exit
/// codes are never confused with liveness.
fn process_alive(pid: u32) -> bool {
    // SAFETY: OpenProcess with query/terminate access on a pid we spawned
    // (or its descendant); the handle is closed on every path.
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            pid,
        );
        if handle.is_null() {
            return false;
        }
        // SAFETY: handle is a live process handle we own.
        let waited = WaitForSingleObject(handle, 0);
        let mut code: u32 = 0;
        // SAFETY: code points to an owned u32; handle is live.
        let got_code = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        if waited == WAIT_OBJECT_0 {
            return false;
        }
        if waited == WAIT_TIMEOUT {
            return true;
        }
        // Unexpected wait result: fall back to the exit code.
        got_code != 0 && code == 259 // STILL_ACTIVE
    }
}

fn kill_pid(pid: u32) {
    // SAFETY: handle is ours for the duration of the call; closed after.
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !handle.is_null() {
            TerminateProcess(handle, 1);
            CloseHandle(handle);
        }
    }
}

fn assert_process_dead(pid: u32, context: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if !process_alive(pid) {
            return;
        }
        if Instant::now() >= deadline {
            kill_pid(pid);
            panic!("{context}: pid {pid} still alive after teardown");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn write_ps1(tag: &str, body: &str) -> std::path::PathBuf {
    // Reuse the shared fixture writer (creates a uniquely-named temp
    // dir), then rename to the .ps1 extension PowerShell expects.
    let written = write_fixture(tag, body);
    let path = written.with_extension("ps1");
    std::fs::rename(&written, &path).expect("rename fixture to .ps1");
    path
}

fn wait_pid_file(path: &std::path::Path) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(text) = std::fs::read_to_string(path)
            && let Ok(pid) = text.trim().parse::<u32>()
        {
            return pid;
        }
        assert!(
            Instant::now() < deadline,
            "pidfile timeout: {}",
            path.display()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn read_stdout(sc: &mut Sidecar, job_id: &str) -> String {
    let result = sc
        .request(
            "read",
            serde_json::json!({ "job_id": job_id, "stream": "stdout", "max_bytes": 1048576 }),
        )
        .expect("read ok");
    result
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// PowerShell leader that immediately spawns a grandchild (which must be
/// contained by the leader's Job Object), records the grandchild pid,
/// then sleeps as the leader.
fn grandchild_fixture(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = unique_temp(tag);
    let pidfile = dir.join("grandchild.pid");
    let script = write_ps1(
        tag,
        "param([string]$PidFile)\n\
         $p = Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -PassThru\n\
         $p.Id | Set-Content -LiteralPath $PidFile\n\
         Start-Sleep 60\n",
    );
    (script, pidfile)
}

fn launch_grandchild_fixture(sc: &mut Sidecar, tag: &str) -> (String, u32, u32) {
    let (script, pidfile) = grandchild_fixture(tag);
    let launched = sc
        .launch(serde_json::json!({
            "command": "powershell",
            "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                     script.to_string_lossy(), pidfile.to_string_lossy()]
        }))
        .expect("launch powershell leader");
    let job_id = launched
        .get("job_id")
        .and_then(|v| v.as_str())
        .expect("job_id")
        .to_string();
    let leader_pid = launched
        .get("pid")
        .and_then(|v| v.as_u64())
        .expect("leader pid") as u32;
    let grandchild_pid = wait_pid_file(&pidfile);
    assert!(process_alive(leader_pid), "leader running before stop");
    assert!(
        process_alive(grandchild_pid),
        "grandchild running before stop"
    );
    (job_id, leader_pid, grandchild_pid)
}

#[test]
fn windows_stop_kills_child_and_grandchild() {
    let mut sc = Sidecar::spawn();
    let (job_id, leader_pid, grandchild_pid) = launch_grandchild_fixture(&mut sc, "win-stop");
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
    assert_process_dead(leader_pid, "stop teardown (leader)");
    assert_process_dead(grandchild_pid, "stop teardown (grandchild)");
    sc.drain_events(Duration::from_millis(300));
    let exited_count = sc
        .events
        .iter()
        .filter(|e| e.get("event").and_then(|v| v.as_str()) == Some("exited"))
        .count();
    assert_eq!(exited_count, 1, "exactly one terminal outcome");
    sc.shutdown_wait();
}

#[test]
fn windows_eof_kills_child_and_grandchild() {
    let mut sc = Sidecar::spawn();
    let (_job_id, leader_pid, grandchild_pid) = launch_grandchild_fixture(&mut sc, "win-eof");
    sc.close_stdin();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match sc.child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            other => panic!("sidecar did not exit on EOF: {other:?}"),
        }
    }
    assert_process_dead(leader_pid, "EOF teardown (leader)");
    assert_process_dead(grandchild_pid, "EOF teardown (grandchild)");
}

#[test]
fn windows_literal_arguments_pass_verbatim() {
    let script = write_ps1(
        "win-args",
        "param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest)\n\
         [Console]::Out.Write(($Rest -join '|'))\n\
         [Console]::Out.Flush()\n",
    );
    let mut sc = Sidecar::spawn();
    let expected_args = [
        "$HOME;echo PWNED",
        "a b  c",
        "`id` $(id) *",
        "quote\"inside",
        "back\\slash\\",
    ];
    let mut args = vec![
        "-NoProfile".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-File".to_string(),
        script.to_string_lossy().into_owned(),
    ];
    args.extend(expected_args.iter().map(|s| s.to_string()));
    let launched = sc
        .launch(serde_json::json!({ "command": "powershell", "args": args }))
        .expect("launch echo");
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
        "echo fixture outcome: {exited}"
    );
    assert_eq!(read_stdout(&mut sc, &job_id), expected_args.join("|"));
    sc.shutdown_wait();
}

#[test]
fn windows_utf16_environment_round_trip() {
    let script = write_ps1(
        "win-env",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n\
         $v = [Environment]::GetEnvironmentVariable('PI_RELAY_TEST_VAR')\n\
         [Console]::Out.Write($v)\n\
         [Console]::Out.Flush()\n",
    );
    let value = "héllo wörld; $HOME `tick` \"quoted\" \\trail\\";
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let mut sc = Sidecar::spawn_with_env(&[]);
    let launched = sc
        .launch(serde_json::json!({
            "command": "powershell",
            "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script.to_string_lossy()],
            "env": { "SystemRoot": system_root, "PI_RELAY_TEST_VAR": value }
        }))
        .expect("launch env fixture");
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
        "env fixture outcome: {exited}"
    );
    assert_eq!(
        read_stdout(&mut sc, &job_id),
        value,
        "UTF-16 env round-trip"
    );

    // Empty environment: block must still be well-formed (double-NUL).
    // Use cmd.exe rather than powershell because .NET CLR requires SystemRoot.
    let launched = sc
        .launch(serde_json::json!({
            "command": "cmd",
            "args": ["/c", "exit", "0"],
            "env": {}
        }))
        .expect("launch with empty env");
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
        "empty-env launch outcome: {exited}"
    );
    sc.shutdown_wait();
}
