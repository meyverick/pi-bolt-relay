//! Loopback readiness probe execution (blocking; run on worker threads
//! by the coordinator). HTTP never follows redirects; only literal
//! loopback targets validated in `watches` ever reach this code.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use crate::protocol::{ApiError, ApiResult, PROBE_POLL_MS};
use crate::watches::{ProbeKind, ProbeTarget};

#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub ready: bool,
    pub reason: Option<String>, // "redirect" | "status" | "deadline" | "probe_error"
    pub diagnostic: Option<String>,
}

fn probe_addr(connect_host: &str, port: u16) -> ApiResult<SocketAddr> {
    let target = (connect_host, port);
    target
        .to_socket_addrs()
        .ok()
        .and_then(|mut it| it.next())
        .ok_or_else(|| ApiError::validation("non_loopback_target", "unresolvable probe target"))
}

/// Run one readiness probe until ready / deadline. HTTP never follows
/// redirects; a 3xx is a terminal-for-this-run `redirect`.
pub fn run_probe(kind: &ProbeKind) -> ProbeOutcome {
    let target = match kind {
        ProbeKind::Http { target } | ProbeKind::Tcp { target } => target,
    };
    let deadline = Instant::now() + Duration::from_millis(target.deadline_ms);
    let mut last_diagnostic: Option<String> = None;
    loop {
        if Instant::now() >= deadline {
            return ProbeOutcome {
                ready: false,
                reason: Some("deadline".into()),
                diagnostic: last_diagnostic,
            };
        }
        let remaining = deadline - Instant::now();
        let attempt_timeout = remaining.min(Duration::from_millis(1000));
        match attempt_once(kind, target, attempt_timeout) {
            Attempt::Ready => {
                return ProbeOutcome {
                    ready: true,
                    reason: None,
                    diagnostic: None,
                };
            }
            Attempt::Redirect(status) => {
                return ProbeOutcome {
                    ready: false,
                    reason: Some("redirect".into()),
                    diagnostic: Some(format!("redirect status {status} not followed")),
                };
            }
            Attempt::NotReady(diag) => last_diagnostic = Some(diag),
        }
        let remaining = deadline.checked_duration_since(Instant::now());
        match remaining {
            None => {
                return ProbeOutcome {
                    ready: false,
                    reason: Some("deadline".into()),
                    diagnostic: last_diagnostic,
                };
            }
            Some(r) if r.is_zero() => {
                return ProbeOutcome {
                    ready: false,
                    reason: Some("deadline".into()),
                    diagnostic: last_diagnostic,
                };
            }
            Some(r) => std::thread::sleep(r.min(Duration::from_millis(PROBE_POLL_MS))),
        }
    }
}

enum Attempt {
    Ready,
    Redirect(u32),
    NotReady(String),
}

fn attempt_once(kind: &ProbeKind, target: &ProbeTarget, timeout: Duration) -> Attempt {
    let addr = match probe_addr(&target.connect_host, target.port) {
        Ok(a) => a,
        Err(e) => return Attempt::NotReady(e.message),
    };
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(s) => s,
        Err(e) => return Attempt::NotReady(e.to_string()),
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    match kind {
        ProbeKind::Tcp { .. } => Attempt::Ready,
        ProbeKind::Http { .. } => {
            let request = format!(
                "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
                if target.path.is_empty() {
                    "/"
                } else {
                    &target.path
                },
                target.host_header
            );
            if let Err(e) = stream.write_all(request.as_bytes()) {
                return Attempt::NotReady(e.to_string());
            }
            // Read only the status line (bounded).
            let mut buf = vec![0u8; 8192];
            let mut filled = 0usize;
            while filled < buf.len() {
                match stream.read(&mut buf[filled..]) {
                    Ok(0) => break,
                    Ok(n) => {
                        filled += n;
                        if buf[..filled].contains(&b'\n') {
                            break;
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => return Attempt::NotReady(e.to_string()),
                }
            }
            let text = String::from_utf8_lossy(&buf[..filled]);
            let Some(status_line) = text.lines().next() else {
                return Attempt::NotReady("empty HTTP response".to_string());
            };
            let status: u32 = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            match status {
                200..=299 => Attempt::Ready,
                300..=399 => Attempt::Redirect(status),
                0 => Attempt::NotReady("unparseable HTTP response".to_string()),
                other => Attempt::NotReady(format!("status {other}")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc::{Sender, channel};
    use std::thread::JoinHandle;

    fn serve_keep_open(response: &'static [u8]) -> (u16, Sender<()>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let (done_tx, done_rx) = channel::<()>();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 1024];
                let n = stream.read(&mut req).unwrap_or(0);
                if n > 0 {
                    let _ = stream.write_all(response);
                    let _ = stream.flush();
                }
                // Hold the socket open until the probe returns to prove
                // we stop after reading the status line rather than EOF.
                let _ = done_rx.recv_timeout(Duration::from_secs(2));
            }
        });
        (port, done_tx, handle)
    }

    fn http_kind(port: u16, deadline_ms: u64) -> ProbeKind {
        ProbeKind::Http {
            target: ProbeTarget {
                connect_host: "127.0.0.1".to_string(),
                host_header: format!("127.0.0.1:{port}"),
                port,
                path: "/".to_string(),
                deadline_ms,
            },
        }
    }

    #[test]
    fn http_ready_stops_after_status_line_without_eof() {
        let resp = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
        let (port, done_tx, handle) = serve_keep_open(resp);
        let outcome = run_probe(&http_kind(port, 2000));
        let _ = done_tx.send(());
        handle.join().expect("server thread");
        assert!(outcome.ready, "expected ready, got {outcome:?}");
        assert_eq!(outcome.reason, None);
    }

    #[test]
    fn http_redirect_refused_stops_after_status_line() {
        let resp = b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/next\r\n\r\n";
        let (port, done_tx, handle) = serve_keep_open(resp);
        let outcome = run_probe(&http_kind(port, 2000));
        let _ = done_tx.send(());
        handle.join().expect("server thread");
        assert!(!outcome.ready);
        assert_eq!(outcome.reason.as_deref(), Some("redirect"));
    }
}
