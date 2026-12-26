//! Windows containment: kill-on-close Job Object assigned to a suspended
//! process before its first instruction runs (`CREATE_SUSPENDED` +
//! `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` / `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`
//! → `AssignProcessToJobObject` → verify `IsProcessInJob` → `ResumeThread`),
//! direct ConPTY for PTY jobs. No `portable-pty`, no shell.
//!
//! All raw-handle handling lives in this module; every `unsafe` call is
//! paired with its safety argument. This code is compile-checked against
//! `x86_64-pc-windows-msvc` from the build host; native execution is
//! verified on a real Windows host (see PROTOCOL.md).

use std::io::{self, Read, Write};
use std::sync::Arc;

use windows_sys::Win32::Foundation::{
    BOOL, CloseHandle, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Console::{
    COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, InitializeProcThreadAttributeList,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION,
    ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject,
};

use crate::os::{ChildControl, ExitStatus, LaunchMode, LaunchSpec, Spawned};
use crate::protocol::{ApiError, ApiResult};
use crate::storage::StreamId;

/// Ref-counted kernel handle: closed exactly once when the last user drops.
pub struct SharedHandle(Arc<HandleInner>);

struct HandleInner(HANDLE);

// SAFETY: HANDLEs are opaque kernel-object references; the Win32 APIs used
// here (ReadFile/WriteFile/WaitForSingleObject/TerminateProcess) are
// documented thread-safe for distinct operations on the same handle, and
// CloseHandle runs only once via Arc previous-count semantics in Drop.
unsafe impl Send for HandleInner {}
unsafe impl Sync for HandleInner {}

impl HandleInner {
    fn from_handle(handle: HANDLE) -> Self {
        Self(handle)
    }
    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for HandleInner {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            // SAFETY: handle created by us, closed exactly once (unique Arc).
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

impl SharedHandle {
    fn new(handle: HANDLE) -> Self {
        Self(Arc::new(HandleInner::from_handle(handle)))
    }
    fn raw(&self) -> HANDLE {
        self.0.raw()
    }
    fn clone_handle(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

struct WinReader(SharedHandle);

impl Read for WinReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let mut read: u32 = 0;
        // SAFETY: handle is a readable pipe; buf is writable for buf.len().
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::ReadFile(
                self.0.raw(),
                buf.as_mut_ptr().cast(),
                buf.len() as u32,
                &mut read,
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Ok(read as usize)
        } else {
            let err = io::Error::last_os_error();
            // ERROR_BROKEN_PIPE (109) / EOF surface as Ok(0) at our layer.
            if err.raw_os_error() == Some(109) || err.raw_os_error() == Some(38) {
                Ok(0)
            } else if read > 0 {
                Ok(read as usize)
            } else {
                Err(err)
            }
        }
    }
}

struct WinWriter(SharedHandle);

impl Write for WinWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let mut written: u32 = 0;
        // SAFETY: handle is a writable pipe; buf is readable for buf.len().
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::WriteFile(
                self.0.raw(),
                buf.as_ptr().cast(),
                buf.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Ok(written as usize)
        } else {
            Err(io::Error::last_os_error())
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct WinControl {
    job: Option<SharedHandle>,
    process: SharedHandle,
    hpcon: Option<HPCON>,
}

// SAFETY: HPCON is an opaque pseudoconsole handle used only via
// ResizePseudoConsole/ClosePseudoConsole from the coordinator thread and
// closed in Drop; the raw pointer never escapes this module.
unsafe impl Send for WinControl {}

impl WinControl {
    fn process_exited(&self) -> bool {
        // SAFETY: process handle is ours; WAIT_OBJECT_0 == 0.
        let rc = unsafe { WaitForSingleObject(self.process.raw(), 0) };
        rc == 0
    }
}

impl ChildControl for WinControl {
    fn terminate(&mut self) {
        if !self.process_exited() {
            // SAFETY: process handle is ours; 1 is the exit code.
            unsafe {
                TerminateProcess(self.process.raw(), 1);
            }
        }
    }
    fn kill(&mut self) {
        if let Some(job) = self.job.take() {
            // SAFETY: job handle is ours; terminates every process in the job.
            unsafe {
                TerminateJobObject(job.raw(), 1);
            }
            // Dropping the (only remaining) job reference closes it; with
            // KILL_ON_JOB_CLOSE any stragglers are terminated too. The
            // `job` local is the last SharedHandle clone at this point
            // except clones held by nobody else — readers hold pipes, not
            // the job — so close happens here.
            drop(job);
        }
        if !self.process_exited() {
            // SAFETY: process handle is ours; 1 is the exit code.
            unsafe {
                TerminateProcess(self.process.raw(), 1);
            }
        }
    }
    fn is_group_gone(&self) -> bool {
        let Some(job) = &self.job else {
            return self.process_exited();
        };
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
            TotalUserTime: 0,
            TotalKernelTime: 0,
            ThisPeriodTotalUserTime: 0,
            ThisPeriodTotalKernelTime: 0,
            TotalPageFaultCount: 0,
            TotalProcesses: 0,
            ActiveProcesses: 0,
            TotalTerminatedProcesses: 0,
        };
        // SAFETY: accounting points to a fully initialized struct of the
        // exact size QueryInformationJobObject expects for this class.
        let ok = unsafe {
            QueryInformationJobObject(
                job.raw(),
                JobObjectBasicAccountingInformation,
                &mut accounting as *mut _ as *mut std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        ok != 0 && accounting.ActiveProcesses == 0
    }
    fn on_leader_exit(&mut self) {
        // Closing the pseudoconsole after leader exit lets the output
        // pipe reach EOF so reader threads finish (teardown order:
        // leader exit → close conpty → drain readers → finalize).
        if let Some(hpcon) = self.hpcon.take() {
            // SAFETY: hpcon was created by us and is taken exactly once.
            unsafe {
                ClosePseudoConsole(hpcon);
            }
        }
    }
    fn resize(&mut self, cols: u16, rows: u16) {
        if let Some(hpcon) = self.hpcon {
            let size = COORD {
                X: cols as i16,
                Y: rows as i16,
            };
            // SAFETY: hpcon was created by us and not yet closed.
            unsafe {
                ResizePseudoConsole(hpcon, size);
            }
        }
    }
}

impl Drop for WinControl {
    fn drop(&mut self) {
        if let Some(hpcon) = self.hpcon.take() {
            // SAFETY: hpcon created by us, closed exactly once here.
            unsafe {
                ClosePseudoConsole(hpcon);
            }
        }
    }
}

fn win_err(context: &str) -> ApiError {
    ApiError::spawn(
        "spawn_failed",
        // SAFETY: GetLastError only reads thread-local last-error state.
        format!("{context}: win32 error {}", unsafe { GetLastError() }),
    )
}

fn wide_zero_terminated(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Windows command-line quoting (CreateProcessW argv encoding).
fn quote_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.bytes().any(|b| b == b' ' || b == b'\t' || b == b'"') {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

fn make_pipe(parent_inheritable: bool) -> ApiResult<(HANDLE, HANDLE)> {
    let mut read_end: HANDLE = std::ptr::null_mut();
    let mut write_end: HANDLE = std::ptr::null_mut();
    let inheritable: BOOL = if parent_inheritable { 1 } else { 0 };
    let attrs = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: inheritable,
    };
    // SAFETY: both out-params point to owned locals; attrs outlives the call.
    let ok = unsafe { CreatePipe(&mut read_end, &mut write_end, &attrs, 0) };
    if ok == 0 {
        return Err(win_err("CreatePipe failed"));
    }
    Ok((read_end, write_end))
}

fn set_non_inheritable(handle: HANDLE) {
    // SAFETY: handle is a live pipe end we own.
    unsafe {
        windows_sys::Win32::Foundation::SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
    }
}

/// Close a set of raw spawn handles plus an optional pseudoconsole on a
/// failure path (handles may be null/INVALID_HANDLE_VALUE; skipped).
fn close_spawn_handles(handles: &[HANDLE], hpcon: HPCON) {
    for handle in handles {
        close_raw(*handle);
    }
    if hpcon != 0 {
        // SAFETY: hpcon != 0 here and was created by us; closed exactly once.
        unsafe { ClosePseudoConsole(hpcon) };
    }
}

pub fn spawn(spec: &LaunchSpec) -> ApiResult<Spawned> {
    // --- Job object (kill-on-close, no breakaway flags set) ---
    // SAFETY: null name = unnamed job; null attrs = default security.
    let job_raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job_raw.is_null() || job_raw == INVALID_HANDLE_VALUE {
        return Err(win_err("CreateJobObjectW failed"));
    }
    let job = SharedHandle::new(job_raw);
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation:
            windows_sys::Win32::System::JobObjects::JOBOBJECT_BASIC_LIMIT_INFORMATION {
                PerProcessUserTimeLimit: 0,
                PerJobUserTimeLimit: 0,
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                MinimumWorkingSetSize: 0,
                MaximumWorkingSetSize: 0,
                ActiveProcessLimit: 0,
                Affinity: 0,
                PriorityClass: 0,
                SchedulingClass: 0,
            },
        IoInfo: windows_sys::Win32::System::Threading::IO_COUNTERS {
            ReadOperationCount: 0,
            WriteOperationCount: 0,
            OtherOperationCount: 0,
            ReadTransferCount: 0,
            WriteTransferCount: 0,
            OtherTransferCount: 0,
        },
        ProcessMemoryLimit: 0,
        JobMemoryLimit: 0,
        PeakProcessMemoryUsed: 0,
        PeakJobMemoryUsed: 0,
    };
    // SAFETY: limits is fully initialized and sized for the extended class.
    let ok = unsafe {
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            &mut limits as *mut _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return Err(win_err("SetInformationJobObject failed"));
    }

    // --- Pipes / pseudoconsole ---
    let pty = spec.mode == LaunchMode::Pty;
    let (stdin_write, stdin_read, stdout_read, stdout_write, stderr_read, stderr_write, hpcon_size) =
        if pty {
            let (in_read, in_write) = make_pipe(true)?;
            let (out_read, out_write) = match make_pipe(true) {
                Ok(pair) => pair,
                Err(e) => {
                    close_spawn_handles(&[in_read, in_write], 0);
                    return Err(e);
                }
            };
            set_non_inheritable(in_write);
            set_non_inheritable(out_read);
            let size = COORD {
                X: spec.cols as i16,
                Y: spec.rows as i16,
            };
            let mut hpcon: HPCON = 0;
            // SAFETY: size is valid; in_read/out_write are the child ends;
            // hpcon receives a new pseudoconsole handle on success.
            let hr = unsafe { CreatePseudoConsole(size, in_read, out_write, 0, &mut hpcon) };
            if hr < 0 {
                close_spawn_handles(&[in_read, in_write, out_read, out_write], 0);
                return Err(ApiError::new(
                    "pty",
                    "pty_init_failed",
                    "CreatePseudoConsole failed",
                ));
            }
            (
                in_write,
                in_read,
                out_read,
                out_write,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hpcon,
            )
        } else {
            let (in_read, in_write) = make_pipe(true)?;
            let (out_read, out_write) = match make_pipe(true) {
                Ok(pair) => pair,
                Err(e) => {
                    close_spawn_handles(&[in_read, in_write], 0);
                    return Err(e);
                }
            };
            let (err_read, err_write) = match make_pipe(true) {
                Ok(pair) => pair,
                Err(e) => {
                    close_spawn_handles(&[in_read, in_write, out_read, out_write], 0);
                    return Err(e);
                }
            };
            set_non_inheritable(in_write);
            set_non_inheritable(out_read);
            set_non_inheritable(err_read);
            (
                in_write, in_read, out_read, out_write, err_read, err_write, 0,
            )
        };

    // --- Attribute list ---
    let attr_count: u32 = 1;
    let mut attr_size: usize = 0;
    // SAFETY: null list + size query is the documented sizing idiom.
    unsafe {
        InitializeProcThreadAttributeList(std::ptr::null_mut(), attr_count, 0, &mut attr_size);
    }
    let mut attr_buffer = vec![0u8; attr_size];
    let attr_list = attr_buffer.as_mut_ptr().cast::<std::ffi::c_void>();
    // SAFETY: buffer has exactly the queried size.
    let ok = unsafe { InitializeProcThreadAttributeList(attr_list, attr_count, 0, &mut attr_size) };
    if ok == 0 {
        close_spawn_handles(
            &[
                stdin_write,
                stdin_read,
                stdout_read,
                stdout_write,
                stderr_read,
                stderr_write,
            ],
            hpcon_size,
        );
        return Err(win_err("InitializeProcThreadAttributeList failed"));
    }

    let handle_list: Vec<HANDLE> = if pty {
        Vec::new()
    } else {
        vec![stdin_read, stdout_write, stderr_write]
    };
    if pty {
        // SAFETY: attr_list valid; value is the HPCON; size is one handle.
        let ok = unsafe {
            UpdateProcThreadAttribute(
                attr_list,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                hpcon_size as *const std::ffi::c_void,
                std::mem::size_of::<HANDLE>(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        if ok == 0 {
            // SAFETY: attr_list was initialized by us and is deleted exactly once.
            unsafe { DeleteProcThreadAttributeList(attr_list) };
            close_raw(stdin_write);
            close_raw(stdin_read);
            close_raw(stdout_read);
            close_raw(stdout_write);
            if hpcon_size != 0 {
                // SAFETY: hpcon_size != 0 here and was created by us; closed exactly once.
                unsafe { ClosePseudoConsole(hpcon_size) };
            }
            return Err(ApiError::new(
                "pty",
                "pty_init_failed",
                "pseudoconsole attribute failed",
            ));
        }
    } else {
        // SAFETY: attr_list valid; handle_list outlives CreateProcess below.
        let ok = unsafe {
            UpdateProcThreadAttribute(
                attr_list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handle_list.as_ptr().cast::<std::ffi::c_void>(),
                handle_list.len() * std::mem::size_of::<HANDLE>(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        if ok == 0 {
            // SAFETY: attr_list was initialized by us and is deleted exactly once.
            unsafe { DeleteProcThreadAttributeList(attr_list) };
            close_raw(stdin_write);
            close_raw(stdin_read);
            close_raw(stdout_read);
            close_raw(stdout_write);
            close_raw(stderr_read);
            close_raw(stderr_write);
            return Err(win_err("HANDLE_LIST attribute failed"));
        }
    }

    // --- Startup info / command line / environment ---
    // SAFETY: all-zero STARTUPINFOW is valid (null pointers / zero fields);
    // cb, flags, std handles, and the attribute list are set explicitly below.
    let mut startup = STARTUPINFOEXW {
        StartupInfo: unsafe { std::mem::zeroed() },
        lpAttributeList: attr_list.cast(),
    };
    startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    if pty {
        startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
        startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    } else {
        startup.StartupInfo.hStdInput = stdin_read;
        startup.StartupInfo.hStdOutput = stdout_write;
        startup.StartupInfo.hStdError = stderr_write;
    }

    let exe_wide = wide_zero_terminated(&spec.exe.to_string_lossy());
    let cmdline = spec
        .argv
        .iter()
        .map(|a| quote_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let mut cmdline_wide = wide_zero_terminated(&cmdline);
    // Environment block: names sorted case-insensitively (CreateProcessW
    // requires alphabetical order), duplicate names differing only by
    // case collapsed (first wins), double-NUL terminated even when empty.
    let mut env_entries: Vec<&(String, String)> = spec.env.iter().collect();
    env_entries.sort_by_key(|e| e.0.to_uppercase());
    env_entries.dedup_by(|a, b| a.0.eq_ignore_ascii_case(&b.0));
    let mut env_block: Vec<u16> = Vec::new();
    for (k, v) in &env_entries {
        env_block.extend(format!("{k}={v}").encode_utf16());
        env_block.push(0);
    }
    env_block.push(0);
    if env_block.len() == 1 {
        env_block.push(0);
    }
    let cwd_wide = wide_zero_terminated(&spec.cwd.to_string_lossy());

    let mut process_info = PROCESS_INFORMATION {
        hProcess: std::ptr::null_mut(),
        hThread: std::ptr::null_mut(),
        dwProcessId: 0,
        dwThreadId: 0,
    };
    // SAFETY: all pointers point to owned, NUL-terminated buffers that live
    // until after the call; startup info references the live attribute list.
    let ok = unsafe {
        CreateProcessW(
            exe_wide.as_ptr(),
            cmdline_wide.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            env_block.as_ptr().cast::<std::ffi::c_void>(),
            cwd_wide.as_ptr(),
            &startup.StartupInfo,
            &mut process_info,
        )
    };
    // SAFETY: attr_list was initialized by us and is deleted exactly once.
    unsafe { DeleteProcThreadAttributeList(attr_list) };
    if ok == 0 {
        close_raw(stdin_write);
        close_raw(stdin_read);
        close_raw(stdout_read);
        close_raw(stdout_write);
        close_raw(stderr_read);
        close_raw(stderr_write);
        if hpcon_size != 0 {
            // SAFETY: hpcon_size != 0 here and was created by us; closed exactly once.
            unsafe { ClosePseudoConsole(hpcon_size) };
        }
        // Dropping `job` closes the (empty) job too.
        return Err(win_err("CreateProcessW failed"));
    }

    let process_handle = SharedHandle::new(process_info.hProcess);
    let thread_handle = process_info.hThread;

    // Bind to the job while suspended — before the child runs anything.
    // SAFETY: both handles are live and owned by us.
    let assigned = unsafe { AssignProcessToJobObject(job.raw(), process_handle.raw()) };
    let mut in_job: BOOL = 0;
    // SAFETY: both handles are live and owned by us; in_job is an owned BOOL.
    let verified = assigned != 0
        && unsafe { IsProcessInJob(process_handle.raw(), job.raw(), &mut in_job) } != 0
        && in_job != 0;
    if !verified {
        // SAFETY: suspended process handle is ours; terminate before resume.
        unsafe {
            TerminateProcess(process_handle.raw(), 1);
            CloseHandle(thread_handle);
        }
        close_spawn_handles(
            &[
                stdin_write,
                stdin_read,
                stdout_read,
                stdout_write,
                stderr_read,
                stderr_write,
            ],
            hpcon_size,
        );
        return Err(ApiError::spawn(
            "spawn_failed",
            "windows containment: process could not be assigned to its job object; nothing was run",
        ));
    }
    // SAFETY: thread handle from CreateProcessW; resume exactly once.
    let resumed = unsafe { ResumeThread(thread_handle) };
    // SAFETY: we own the primary thread handle and no longer need it.
    unsafe {
        CloseHandle(thread_handle);
    }
    if resumed == u32::MAX {
        // SAFETY: suspended process handle is ours; terminate before reporting failure.
        unsafe {
            TerminateProcess(process_handle.raw(), 1);
        }
        close_spawn_handles(
            &[
                stdin_write,
                stdin_read,
                stdout_read,
                stdout_write,
                stderr_read,
                stderr_write,
            ],
            hpcon_size,
        );
        return Err(win_err("ResumeThread failed"));
    }

    // Parent copies of child ends are no longer needed (the child inherited
    // its own duplicates via HANDLE_LIST / the pseudoconsole).
    close_raw(stdin_read);
    close_raw(stdout_write);
    close_raw(stderr_write);

    let waiter_process = process_handle.clone_handle();
    let pid = process_info.dwProcessId;
    let waiter = move || {
        // SAFETY: process handle is ours (shared clone); INFINITE wait.
        unsafe {
            WaitForSingleObject(waiter_process.raw(), u32::MAX);
        }
        let mut code: u32 = 0;
        // SAFETY: code points to an owned u32.
        let ok = unsafe { GetExitCodeProcess(waiter_process.raw(), &mut code) };
        if ok != 0 {
            ExitStatus {
                code: Some(code as i32),
                signal: None,
            }
        } else {
            ExitStatus {
                code: None,
                signal: None,
            }
        }
    };

    let control = WinControl {
        job: Some(job),
        process: process_handle,
        hpcon: if hpcon_size == 0 {
            None
        } else {
            Some(hpcon_size)
        },
    };

    if pty {
        Ok(Spawned {
            pid: Some(pid),
            stdin: Some(Box::new(WinWriter(SharedHandle::new(stdin_write)))),
            outputs: vec![(
                StreamId::Merged,
                Box::new(WinReader(SharedHandle::new(stdout_read))) as Box<dyn Read + Send>,
            )],
            control: Box::new(control),
            waiter: Box::new(waiter),
        })
    } else {
        Ok(Spawned {
            pid: Some(pid),
            stdin: Some(Box::new(WinWriter(SharedHandle::new(stdin_write)))),
            outputs: vec![
                (
                    StreamId::Stdout,
                    Box::new(WinReader(SharedHandle::new(stdout_read))) as Box<dyn Read + Send>,
                ),
                (
                    StreamId::Stderr,
                    Box::new(WinReader(SharedHandle::new(stderr_read))) as Box<dyn Read + Send>,
                ),
            ],
            control: Box::new(control),
            waiter: Box::new(waiter),
        })
    }
}

fn close_raw(handle: HANDLE) {
    if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
        // SAFETY: handle is a live pipe end owned solely by this branch.
        unsafe {
            CloseHandle(handle);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_rules() {
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_arg("C:\\path\\"), "C:\\path\\");
        assert_eq!(quote_arg("C:\\my path\\"), "\"C:\\my path\\\\\"");
        assert_eq!(quote_arg("a\\ b\""), "\"a\\ b\\\"\"");
        assert_eq!(quote_arg("a\\\"b"), "\"a\\\\\\\"b\"");
    }
}
