//! POSIX containment: `pipe2(O_CLOEXEC)` / `posix_openpty` → `fork` →
//! child `chdir` + `setsid` (+ `TIOCSCTTY` for PTY) + `dup2` → `execve`.
//! Termination via `kill(-pgid, SIGTERM|SIGKILL)`.
//!
//! Safety: between `fork` and `execve` the child calls only
//! async-signal-safe functions (`chdir`, `setsid`, `ioctl`, `dup2`,
//! `close`, `write`, `_exit`, `execve`). All argument/env C strings are
//! built before the fork. Every fd created here (and every fd Rust's std
//! creates with CLOEXEC) is closed at exec, so concurrent launches cannot
//! leak descriptors into one another, and the sidecar's control pipes are
//! never inherited by a managed child (its 0/1/2 are replaced by `dup2`).

use std::ffi::{CString, c_int};
use std::fs::File;
use std::io::Read;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};

use crate::os::{ChildControl, ExitStatus, LaunchMode, LaunchSpec, Spawned};
use crate::protocol::{ApiError, ApiResult};
use crate::storage::StreamId;

/// Serializes the pipe-create → CLOEXEC → fork window process-wide, so
/// the non-atomic macOS fallback below cannot leak descriptors into a
/// concurrent launch's child. Held from fd creation until the parent has
/// seen the exec error pipe reach EOF (exec completed) in `spawn`.
static SPAWN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn spawn_lock() -> std::sync::MutexGuard<'static, ()> {
    SPAWN_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_cloexec(fd: RawFd) {
    // SAFETY: fd is a pipe end we just created; F_GETFD/F_SETFD are safe.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

fn pipe_cloexec() -> ApiResult<(RawFd, RawFd)> {
    #[cfg(target_os = "linux")]
    {
        let mut fds: [c_int; 2] = [-1, -1];
        // SAFETY: fds points to a valid 2-element array; pipe2 writes both ends.
        let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
        if rc != 0 {
            return Err(ApiError::spawn("spawn_failed", "pipe2 failed"));
        }
        Ok((fds[0], fds[1]))
    }
    #[cfg(not(target_os = "linux"))]
    {
        // macOS has no pipe2 in libc's bindings: pipe() + immediate
        // FD_CLOEXEC, safe because callers hold SPAWN_LOCK across the
        // whole create→fork→exec window (see SPAWN_LOCK above).
        let mut fds: [c_int; 2] = [-1, -1];
        // SAFETY: fds points to a valid 2-element array.
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        if rc != 0 {
            return Err(ApiError::spawn("spawn_failed", "pipe failed"));
        }
        set_cloexec(fds[0]);
        set_cloexec(fds[1]);
        Ok((fds[0], fds[1]))
    }
}

fn ioctl_ctty(fd: RawFd) -> c_int {
    // SAFETY: fd is our openpty slave; arg 0 requests controlling tty.
    // (libc ioctl request/arg are c_ulong on both Linux and macOS.)
    unsafe { libc::ioctl(fd, libc::TIOCSCTTY as libc::c_ulong, 0u64) }
}

fn child_errno() -> c_int {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: __error() returns the thread-local errno pointer.
        unsafe { *libc::__error() }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // SAFETY: __errno_location() returns the thread-local errno pointer.
        unsafe { *libc::__errno_location() }
    }
}

fn spawn_error(stage: &'static str, code: &'static str, message: String) -> ApiError {
    ApiError::new(stage, code, message)
}

fn errno_message(errno: c_int) -> String {
    // SAFETY: strerror returns a static string; read before any other call.
    let ptr = unsafe { libc::strerror(errno) };
    if ptr.is_null() {
        return format!("errno {errno}");
    }
    // SAFETY: ptr is the static strerror string for the copied errno; only read here.
    let cstr = unsafe { std::ffi::CStr::from_ptr(ptr) };
    cstr.to_string_lossy().into_owned()
}

struct PosixControl {
    pgid: c_int,
    master: Option<File>,
}

impl ChildControl for PosixControl {
    fn terminate(&mut self) {
        // SAFETY: pgid is our setsid child pid; negative targets the group.
        unsafe {
            libc::kill(-self.pgid, libc::SIGTERM);
        }
    }
    fn kill(&mut self) {
        // SAFETY: see terminate.
        unsafe {
            libc::kill(-self.pgid, libc::SIGKILL);
        }
    }
    fn is_group_gone(&self) -> bool {
        // Linux: a zombie (already-dead, unreaped) descendant still
        // occupies its process-group slot, so kill(-pgid, 0) succeeds
        // for groups whose members are all dead but not yet reaped by
        // their parent — which, for orphans reparented to a non-reaping
        // PID 1 (e.g. `sleep infinity` containers), can be forever.
        // Scan /proc and count only non-zombie members as live. This
        // never reaps anything (no waitpid), so per-job waiter exit
        // statuses are never stolen, and live-member detection is
        // unchanged for running processes.
        #[cfg(target_os = "linux")]
        {
            if let Some(has_live) = linux_group_has_live_member(self.pgid) {
                return !has_live;
            }
        }
        // Fallback (macOS, or /proc unavailable): existence probe.
        // SAFETY: kill(pid,0) is a pure existence probe.
        let rc = unsafe { libc::kill(-self.pgid, 0) };
        if rc == 0 {
            return false;
        }
        let err = std::io::Error::last_os_error();
        err.raw_os_error() == Some(libc::ESRCH)
    }
    fn resize(&mut self, cols: u16, rows: u16) {
        if let Some(master) = &self.master {
            set_winsize(master.as_raw_fd(), cols, rows);
        }
    }
}

/// Linux /proc scan: does process group `pgid` have any member that is
/// not a zombie/dead entry? `None` when /proc is unreadable (caller
/// falls back to the kill() existence probe). Processes that vanish
/// mid-scan are skipped; a member in state Z/X/x is already dead and
/// does not count as a survivor.
#[cfg(target_os = "linux")]
fn linux_group_has_live_member(pgid: c_int) -> Option<bool> {
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid_str) = name.to_str() else {
            continue;
        };
        if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        // /proc/<pid>/stat: "pid (comm) state ppid pgrp ..." — comm may
        // contain spaces/parens, so parse fields after the LAST ')'.
        let Some(close) = stat.rfind(')') else {
            continue;
        };
        let mut fields = stat[close + 1..].split_whitespace();
        let Some(state) = fields.next() else { continue };
        let Some(_ppid) = fields.next() else { continue };
        let Some(pgrp) = fields.next() else { continue };
        let is_member = pgrp.parse::<c_int>().ok() == Some(pgid);
        let is_dead = matches!(state, "Z" | "X" | "x");
        if is_member && !is_dead {
            return Some(true);
        }
    }
    Some(false)
}

fn set_winsize(fd: RawFd, cols: u16, rows: u16) {
    let winsize = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: fd is a tty master/slave we own; winsize is fully initialized.
    unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ, &winsize);
    }
}

/// PTY pair allocation seam (testable without a production backdoor):
/// production uses `DefaultPtyAllocator` (`openpty`); tests inject a
/// failing allocator to prove strict PTY-failure semantics.
pub trait PtyAllocator: Send + Sync {
    fn open_pty(&self, cols: u16, rows: u16) -> std::io::Result<(RawFd, RawFd)>;
}

pub struct DefaultPtyAllocator;

impl PtyAllocator for DefaultPtyAllocator {
    fn open_pty(&self, cols: u16, rows: u16) -> std::io::Result<(RawFd, RawFd)> {
        let mut master: c_int = -1;
        let mut slave: c_int = -1;
        let mut winsize = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        winsize.ws_col = cols;
        winsize.ws_row = rows;
        // SAFETY: all out-params point to owned locals; termios null = sane defaults.
        let rc = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::addr_of_mut!(winsize),
            )
        };
        if rc != 0 {
            // SAFETY: both fds are ours to close (may be -1 after failure).
            unsafe {
                if master >= 0 {
                    libc::close(master);
                }
                if slave >= 0 {
                    libc::close(slave);
                }
            }
            return Err(std::io::Error::last_os_error());
        }
        Ok((master, slave))
    }
}

pub fn spawn(spec: &LaunchSpec) -> ApiResult<Spawned> {
    spawn_with(spec, &DefaultPtyAllocator)
}

pub fn spawn_with(spec: &LaunchSpec, pty_alloc: &dyn PtyAllocator) -> ApiResult<Spawned> {
    let exe_c = CString::new(spec.exe.as_os_str().as_encoded_bytes())
        .map_err(|_| ApiError::spawn("spawn_failed", "executable path contains NUL"))?;
    let argv_c: Vec<CString> = spec
        .argv
        .iter()
        .map(|a| CString::new(a.as_str()))
        .collect::<Result<_, _>>()
        .map_err(|_| ApiError::validation("invalid_value", "argument contains NUL"))?;
    let env_c: Vec<CString> = spec
        .env
        .iter()
        .map(|(k, v)| CString::new(format!("{k}={v}")))
        .collect::<Result<_, _>>()
        .map_err(|_| ApiError::validation("env_invalid", "environment entry contains NUL"))?;
    let cwd_c = CString::new(spec.cwd.as_os_str().as_encoded_bytes())
        .map_err(|_| ApiError::spawn("spawn_failed", "cwd contains NUL"))?;

    // Hold the launch lock from fd creation until exec is confirmed
    // (error-pipe EOF) or the child is reaped: see SPAWN_LOCK.
    let _spawn_guard = spawn_lock();
    // Error pipe: child writes errno on pre-exec failure; successful exec
    // closes the write end (O_CLOEXEC) so the parent reads EOF.
    let (err_r, err_w) = pipe_cloexec()?;

    let (stdin_r, stdin_w, stdout_r, stdout_w, stderr_r, stderr_w);
    let (master_fd, slave_fd);
    if spec.mode == LaunchMode::Pty {
        let (master, slave) = match pty_alloc.open_pty(spec.cols, spec.rows) {
            Ok(pair) => pair,
            Err(_) => {
                // SAFETY: err_r/err_w are the error pipe ends owned by this branch.
                unsafe {
                    libc::close(err_r);
                    libc::close(err_w);
                }
                return Err(spawn_error(
                    "pty",
                    "pty_init_failed",
                    "pty allocation failed; no process was started".to_string(),
                ));
            }
        };
        set_cloexec(master);
        set_cloexec(slave);
        master_fd = master;
        slave_fd = slave;
        stdin_r = -1;
        stdin_w = -1;
        stdout_r = -1;
        stdout_w = -1;
        stderr_r = -1;
        stderr_w = -1;
    } else {
        let a = pipe_cloexec();
        let b = a.as_ref().ok().map(|_| pipe_cloexec());
        let c = match &b {
            Some(Ok(_)) => Some(pipe_cloexec()),
            _ => None,
        };
        let (a, b, c) = match (a, b, c) {
            (Ok(a), Some(Ok(b)), Some(Ok(c))) => (a, b, c),
            (Err(e), _, _) => {
                // SAFETY: err_r/err_w are the error pipe ends owned by this branch.
                unsafe {
                    libc::close(err_r);
                    libc::close(err_w);
                }
                return Err(e);
            }
            (_, Some(Err(e)), _) => {
                // SAFETY: err_r/err_w are the error pipe ends owned by this branch.
                unsafe {
                    libc::close(err_r);
                    libc::close(err_w);
                }
                return Err(e);
            }
            (_, _, Some(Err(e))) => {
                // SAFETY: err_r/err_w are the error pipe ends owned by this branch.
                unsafe {
                    libc::close(err_r);
                    libc::close(err_w);
                }
                return Err(e);
            }
            _ => unreachable!(),
        };
        stdin_r = a.0;
        stdin_w = a.1;
        stdout_r = b.0;
        stdout_w = b.1;
        stderr_r = c.0;
        stderr_w = c.1;
        master_fd = -1;
        slave_fd = -1;
    }

    let argv_ptrs: Vec<*const std::ffi::c_char> = argv_c
        .iter()
        .map(|c| c.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();
    let env_ptrs: Vec<*const std::ffi::c_char> = env_c
        .iter()
        .map(|c| c.as_ptr())
        .chain(std::iter::once(std::ptr::null()))
        .collect();

    // SAFETY: fork duplicates the calling thread; the child branch below
    // uses only async-signal-safe calls until execve/_exit.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        // SAFETY: closing every fd created for this failed launch.
        unsafe {
            for fd in [
                err_r, err_w, stdin_r, stdin_w, stdout_r, stdout_w, stderr_r, stderr_w, master_fd,
                slave_fd,
            ] {
                if fd >= 0 {
                    libc::close(fd);
                }
            }
        }
        return Err(ApiError::spawn("spawn_failed", "fork failed"));
    }
    if pid == 0 {
        // ---- child (async-signal-safe operations only) ----
        // SAFETY: between fork and exec the child calls only
        // async-signal-safe functions on pre-built C strings (see fork comment).
        unsafe {
            let fail = |errno: c_int| -> ! {
                let bytes = errno.to_ne_bytes();
                let _ = libc::write(err_w, bytes.as_ptr().cast(), 4);
                libc::_exit(127);
            };
            if libc::chdir(cwd_c.as_ptr()) != 0 {
                fail(child_errno());
            }
            if libc::setsid() == -1 {
                fail(child_errno());
            }
            if spec.mode == LaunchMode::Pty {
                if ioctl_ctty(slave_fd) != 0 {
                    // Best effort: many systems also work without it, but
                    // report honestly rather than running uncontained-ish.
                    fail(child_errno());
                }
                if libc::dup2(slave_fd, 0) < 0
                    || libc::dup2(slave_fd, 1) < 0
                    || libc::dup2(slave_fd, 2) < 0
                {
                    fail(child_errno());
                }
            } else {
                if libc::dup2(stdin_r, 0) < 0
                    || libc::dup2(stdout_w, 1) < 0
                    || libc::dup2(stderr_w, 2) < 0
                {
                    fail(child_errno());
                }
            }
            for fd in [
                err_r, stdin_r, stdin_w, stdout_r, stdout_w, stderr_r, stderr_w, master_fd,
                slave_fd,
            ] {
                if fd > 2 {
                    libc::close(fd);
                }
            }
            libc::execve(exe_c.as_ptr(), argv_ptrs.as_ptr(), env_ptrs.as_ptr());
            fail(child_errno());
        }
    }

    // ---- parent ----
    // SAFETY: closing our copies of the child-side pipe ends; the child owns its duplicates.
    unsafe {
        for fd in [err_w, stdin_r, stdout_w, stderr_w, slave_fd] {
            if fd >= 0 {
                libc::close(fd);
            }
        }
    }
    // Read the error pipe to EOF (exec) or an errno.
    let mut err_file = {
        // SAFETY: err_r is owned by us and never closed elsewhere now.
        unsafe { File::from_raw_fd(err_r) }
    };
    let mut errno_buf = [0u8; 4];
    let mut got: usize = 0;
    loop {
        match err_file.read(&mut errno_buf[got..]) {
            Ok(0) => break,
            Ok(n) => {
                got += n;
                if got >= 4 {
                    break;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    drop(err_file);
    if got == 4 {
        let errno = c_int::from_ne_bytes(errno_buf);
        // Reap the failed child so no zombie remains.
        let mut status: c_int = 0;
        // SAFETY: pid is our forked child; blocking waitpid reaps it.
        unsafe {
            libc::waitpid(pid, &mut status, 0);
        }
        // SAFETY: closing the remaining parent-side pipe ends after reaping.
        unsafe {
            for fd in [stdin_w, stdout_r, stderr_r, master_fd] {
                if fd >= 0 {
                    libc::close(fd);
                }
            }
        }
        let code = if errno == libc::ENOENT {
            "executable_not_found"
        } else if errno == libc::EACCES {
            "not_executable"
        } else {
            "spawn_failed"
        };
        return Err(ApiError::spawn(
            code,
            format!("exec failed: {}", errno_message(errno)),
        ));
    }

    let pgid = pid;
    if spec.mode == LaunchMode::Pty {
        // SAFETY: master_fd is our openpty master; from_raw_fd takes ownership.
        let master_file = unsafe { File::from_raw_fd(master_fd) };
        let clone_or_kill = |file: &File| -> ApiResult<File> {
            match file.try_clone() {
                Ok(f) => Ok(f),
                Err(_) => {
                    // SAFETY: pgid is our just-forked child group.
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                    let _ = wait_child(pid);
                    Err(ApiError::spawn("spawn_failed", "pty clone failed"))
                }
            }
        };
        let stdin_file = clone_or_kill(&master_file)?;
        let reader_file = clone_or_kill(&master_file)?;
        let control = PosixControl {
            pgid,
            master: Some(master_file),
        };
        let waiter = move || wait_child(pid);
        Ok(Spawned {
            pid: u32::try_from(pid).ok(),
            stdin: Some(Box::new(stdin_file)),
            outputs: vec![(
                StreamId::Merged,
                Box::new(reader_file) as Box<dyn Read + Send>,
            )],
            control: Box::new(control),
            waiter: Box::new(waiter),
        })
    } else {
        // SAFETY: fds are the parent ends of our pipes; take ownership.
        let stdin_file = unsafe { File::from_raw_fd(stdin_w) };
        // SAFETY: stdout_r is the parent end of our pipe; take ownership.
        let stdout_file = unsafe { File::from_raw_fd(stdout_r) };
        // SAFETY: stderr_r is the parent end of our pipe; take ownership.
        let stderr_file = unsafe { File::from_raw_fd(stderr_r) };
        let waiter = move || wait_child(pid);
        Ok(Spawned {
            pid: u32::try_from(pid).ok(),
            stdin: Some(Box::new(stdin_file)),
            outputs: vec![
                (
                    StreamId::Stdout,
                    Box::new(stdout_file) as Box<dyn Read + Send>,
                ),
                (
                    StreamId::Stderr,
                    Box::new(stderr_file) as Box<dyn Read + Send>,
                ),
            ],
            control: Box::new(PosixControl { pgid, master: None }),
            waiter: Box::new(waiter),
        })
    }
}

fn wait_child(pid: c_int) -> ExitStatus {
    loop {
        let mut status: c_int = 0;
        // SAFETY: pid is our child; waitpid fills status. EINTR retries.
        let rc = unsafe { libc::waitpid(pid, &mut status, 0) };
        if rc == pid {
            if libc::WIFEXITED(status) {
                return ExitStatus {
                    code: Some(libc::WEXITSTATUS(status)),
                    signal: None,
                };
            }
            if libc::WIFSIGNALED(status) {
                return ExitStatus {
                    code: None,
                    signal: Some(crate::os::signal_name(libc::WTERMSIG(status))),
                };
            }
            return ExitStatus {
                code: None,
                signal: Some("SIG_UNKNOWN".to_string()),
            };
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return ExitStatus {
            code: None,
            signal: Some("SIG_UNKNOWN".to_string()),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::LaunchMode;
    use std::path::PathBuf;

    struct FailingAllocator;

    impl PtyAllocator for FailingAllocator {
        fn open_pty(&self, _cols: u16, _rows: u16) -> std::io::Result<(RawFd, RawFd)> {
            Err(std::io::Error::other("injected allocation failure"))
        }
    }

    fn true_spec(mode: LaunchMode) -> LaunchSpec {
        LaunchSpec {
            exe: ["/usr/bin/true", "/bin/true"]
                .iter()
                .map(PathBuf::from)
                .find(|candidate| candidate.exists())
                .expect("true binary"),
            argv: vec!["true".to_string()],
            cwd: std::env::temp_dir(),
            env: Vec::new(),
            mode,
            cols: 80,
            rows: 24,
        }
    }

    #[test]
    fn pty_allocation_failure_is_strict_and_pipe_still_works() {
        // PTY allocation failure: pty_init_failed, and no child is started
        // (spawn_with returns before fork on this path by construction).
        let err = spawn_with(&true_spec(LaunchMode::Pty), &FailingAllocator)
            .err()
            .expect("pty launch must fail");
        assert_eq!(err.stage, "pty");
        assert_eq!(err.code, "pty_init_failed");
        // Pipe launches are unaffected by the same allocator.
        let spawned = spawn_with(&true_spec(LaunchMode::Pipe), &FailingAllocator)
            .expect("pipe launch must succeed");
        let crate::os::Spawned { waiter, .. } = spawned;
        let status = waiter();
        assert_eq!(status.code, Some(0));
    }
}
