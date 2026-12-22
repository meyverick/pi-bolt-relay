//! pi-bolt-relay-supervisor: lazy Rust process-supervisor sidecar.
//!
//! Threading (std::thread + mpsc, no async runtime):
//! - stdin reader thread: NDJSON lines -> coordinator (`Msg::Line`), EOF ->
//!   `Msg::Eof` watchdog teardown.
//! - stdout writer thread: owns serialized NDJSON output (responses+events).
//! - coordinator thread (main): jobs state machine (see jobs.rs).
//! - per-job reader/waiter/input-writer and probe worker threads.

mod jobs;
mod os;
mod probe;
mod prompt;
mod protocol;
mod screen;
mod storage;
mod watches;

use std::io::{BufRead, BufReader, Write};
use std::sync::mpsc;

use jobs::{Coordinator, Msg};
use protocol::MAX_LINE_BYTES;

fn main() {
    let (msg_tx, msg_rx) = mpsc::channel::<Msg>();
    let (out_tx, out_rx) = mpsc::channel::<String>();

    // Control-stdin reader thread.
    let reader_tx = msg_tx.clone();
    let _stdin_thread = std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            match read_line_capped(&mut reader, &mut line) {
                ReadOutcome::Line => {
                    let text = String::from_utf8_lossy(&line).into_owned();
                    let trimmed = text.trim_end_matches(['\n', '\r']);
                    if trimmed.is_empty() {
                        continue;
                    }
                    if reader_tx.send(Msg::Line(trimmed.to_string())).is_err() {
                        return;
                    }
                }
                ReadOutcome::Oversized => {
                    if reader_tx.send(Msg::OversizedLine).is_err() {
                        return;
                    }
                }
                ReadOutcome::Eof => {
                    let _ = reader_tx.send(Msg::Eof);
                    return;
                }
            }
        }
    });

    // Control-stdout writer thread: the only writer of process stdout.
    let writer_thread = std::thread::spawn(move || {
        let stdout = std::io::stdout();
        let mut lock = stdout.lock();
        let mut failed = false;
        while let Ok(line) = out_rx.recv() {
            // A failed stdout write (dead host) must never exit the
            // process directly: the coordinator may still be tearing
            // down managed process trees. Drain and discard instead;
            // teardown completion is what ends the process.
            if failed {
                continue;
            }
            if lock.write_all(line.as_bytes()).is_err()
                || lock.write_all(b"\n").is_err()
                || lock.flush().is_err()
            {
                failed = true;
            }
        }
    });

    let mut coordinator = Coordinator::new(out_tx, msg_tx.clone());
    coordinator.run(msg_rx);

    drop(msg_tx);
    // The stdin reader thread is intentionally not joined: after a
    // `shutdown` op it may be blocked reading the still-open host pipe,
    // and returning from main terminates the process regardless.
    // Dropping the coordinator drops its out_tx clone; the writer thread
    // drains remaining lines, flushes, and exits.
    drop(coordinator);
    let _ = writer_thread.join();
}

enum ReadOutcome {
    Line,
    Oversized,
    Eof,
}

/// Read one `\n`-terminated line with a hard byte cap. Oversized lines are
/// consumed to their newline and reported once.
fn read_line_capped(reader: &mut impl BufRead, out: &mut Vec<u8>) -> ReadOutcome {
    let mut byte = [0u8; 1];
    let mut oversized = false;
    loop {
        match reader.read(&mut byte) {
            Ok(0) => {
                if out.is_empty() && !oversized {
                    return ReadOutcome::Eof;
                }
                return if oversized {
                    ReadOutcome::Oversized
                } else {
                    ReadOutcome::Line
                };
            }
            Ok(_) => {
                if byte[0] == b'\n' {
                    return if oversized {
                        ReadOutcome::Oversized
                    } else {
                        ReadOutcome::Line
                    };
                }
                if !oversized {
                    if out.len() >= MAX_LINE_BYTES {
                        oversized = true;
                        out.clear();
                    } else {
                        out.push(byte[0]);
                    }
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return ReadOutcome::Eof,
        }
    }
}
