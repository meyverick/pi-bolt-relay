//! Platform process containment seam. Jobs talk to this trait object API;
//! POSIX and Windows implementations own their unsafe OS calls.

pub mod path;

#[cfg(unix)]
pub mod posix;
#[cfg(windows)]
pub mod windows;

use std::io::{Read, Write};
use std::path::PathBuf;

use crate::protocol::ApiResult;
use crate::storage::StreamId;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchMode {
    Pipe,
    Pty,
}

impl LaunchMode {
    pub fn name(self) -> &'static str {
        match self {
            Self::Pipe => "pipe",
            Self::Pty => "pty",
        }
    }
}

#[derive(Debug, Clone)]
pub struct LaunchSpec {
    pub exe: PathBuf,
    /// Full argv including argv[0] (the command exactly as requested).
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub mode: LaunchMode,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitStatus {
    pub code: Option<i32>,
    pub signal: Option<String>,
}

/// Messages from platform reader/waiter threads into the coordinator.
#[derive(Debug)]
pub enum OsMsg {
    Output { stream: StreamId, bytes: Vec<u8> },
    ReaderDone { stream: StreamId },
    Exited { status: ExitStatus },
}

/// Platform containment control (process-group / job-object operations).
pub trait ChildControl: Send {
    fn terminate(&mut self);
    fn kill(&mut self);
    /// True when no known descendant remains in the containment unit.
    fn is_group_gone(&self) -> bool;
    fn resize(&mut self, _cols: u16, _rows: u16) {}
    /// Called once after the leader physically exits (e.g. close a
    /// pseudoconsole so its output pipe reaches EOF and readers finish).
    fn on_leader_exit(&mut self) {}
}

pub struct Spawned {
    pub pid: Option<u32>,
    pub stdin: Option<Box<dyn Write + Send>>,
    /// (stream, blocking reader) pairs; the coordinator spawns one
    /// reader thread per entry.
    pub outputs: Vec<(StreamId, Box<dyn Read + Send>)>,
    pub control: Box<dyn ChildControl>,
    pub waiter: Box<dyn FnOnce() -> ExitStatus + Send>,
}

#[cfg(unix)]
pub fn spawn(spec: &LaunchSpec) -> ApiResult<Spawned> {
    posix::spawn(spec)
}

#[cfg(windows)]
pub fn spawn(spec: &LaunchSpec) -> ApiResult<Spawned> {
    windows::spawn(spec)
}

#[cfg(not(any(unix, windows)))]
pub fn spawn(_spec: &LaunchSpec) -> ApiResult<Spawned> {
    Err(crate::protocol::ApiError::spawn(
        "spawn_failed",
        "unsupported platform",
    ))
}

pub fn containment_kind() -> &'static str {
    #[cfg(windows)]
    {
        "windows_job_object"
    }
    #[cfg(not(windows))]
    {
        "posix_process_group"
    }
}

pub fn containment_note() -> Option<&'static str> {
    #[cfg(unix)]
    {
        Some(
            "POSIX process-group containment: descendants calling setsid() leave the process group and cannot be terminated or detected reliably; if such a descendant keeps an inherited output stream open, cleanup is reported incomplete, otherwise cleanup may be reported complete while it still runs",
        )
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(unix)]
pub fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        6 => "SIGABRT".to_string(),
        8 => "SIGFPE".to_string(),
        9 => "SIGKILL".to_string(),
        11 => "SIGSEGV".to_string(),
        13 => "SIGPIPE".to_string(),
        14 => "SIGALRM".to_string(),
        15 => "SIGTERM".to_string(),
        _ => format!("SIG{signal}"),
    }
}
