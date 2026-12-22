#!/usr/bin/env python3
"""Interactive TUI /reload driver for the pi-bolt live harness (task 7.2).

Drives the compiled pi-bolt TUI under a PTY (python pty module):
  1. start `pi-bolt --relay` in the trusted project,
  2. send a prompt; the stub model spawns worker-a and launches a
     long-running supervised `sleep 30` pipe job,
  3. wait for the stub's setup-done flag file, snapshot supervisor +
     sleep PIDs from /proc,
  4. send `/reload`, wait for the "Reloaded keybindings..." banner,
     drop the reloaded flag file the stub watches for,
  5. assert (by PID) the old supervisor and sleep job are gone,
  6. send a second prompt; the stub lists live agents (old worker
     must be gone), respawns, and relaunches a supervised job,
  7. snapshot the new supervisor PID, `/quit`, verify clean exit.

Writes a JSON result file (argv[5]) and prints progress lines.
Exit 0 iff every driver-side step succeeded.
"""

import json
import os
import re
import pty
import select
import signal
import struct
import sys
import termios
import time
import fcntl

BIN = sys.argv[1]
AGENT_DIR = sys.argv[2]
PROJECT = sys.argv[3]
WORK_DIR = sys.argv[4]
RESULT_PATH = sys.argv[5]

SETUP_FLAG = os.path.join(WORK_DIR, "tui-setup.done")
RELOADED_FLAG = os.path.join(WORK_DIR, "tui-reloaded.flag")
AFTER_FLAG = os.path.join(WORK_DIR, "tui-after.done")
RAW_LOG = os.path.join(WORK_DIR, "tui-raw.log")

result = {
    "startupSeen": False,
    "setupDone": False,
    "supervisorBefore": [],
    "sleepBefore": [],
    "reloadBannerSeen": False,
    "supervisorGoneAfterReload": False,
    "sleepGoneAfterReload": False,
    "supervisorAfterRelaunch": [],
    "exitedCleanly": False,
    "footerProcessSeen": False,
    "footerProcessText": "",
    "errors": [],
}

# /relay footer status (ui.ts formatRelayFooterStatus), e.g.
# "relay: 1 agent | 0 unread | 1 process". The process segment only
# appears while at least one supervised job is running.
FOOTER_PROCESS_RE = re.compile(
        r"relay: \d+ agents?(?: \(\d+ working\))? \| \d+ unread \| [1-9]\d* process"
)

raw = open(RAW_LOG, "wb", buffering=0)
buf = b""

_ANSI_RE = re.compile(rb"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07")


def stripped(data):
    return _ANSI_RE.sub(b"", data).decode("utf-8", "replace")


def log(*args):
    print(*args, flush=True)


def drain_until(predicate, timeout, label):
    """Read PTY output until predicate(buf_bytes) or timeout."""
    global buf
    deadline = time.time() + timeout
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.5)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            buf += data
            raw.write(data)
        if predicate(stripped(buf)):
            log(f"[ok] {label}")
            return True
    log(f"[timeout] {label}")
    return False


def drain_seconds(seconds):
    global buf
    deadline = time.time() + seconds
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.5)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            buf += data
            raw.write(data)


def wait_file(path, timeout, label):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if os.path.exists(path):
            log(f"[ok] {label}")
            return True
        drain_seconds(0.5)
    log(f"[timeout] {label}")
    return False


def proc_pids(needle):
    pids = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as fh:
                cmdline = fh.read().replace(b"\x00", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        if needle in cmdline and "tui-reload.py" not in cmdline:
            # exclude zombies (state Z) -- gone for our purposes
            try:
                with open(f"/proc/{name}/status") as fh:
                    status = fh.read()
                if "\nState:\tZ" in status:
                    continue
            except OSError:
                continue
            pids.append(int(name))
    return sorted(pids)


def pid_alive(pid):
    try:
        with open(f"/proc/{pid}/status") as fh:
            return "\nState:\tZ" not in fh.read()
    except OSError:
        return False


def wait_pid_gone(pid, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not pid_alive(pid):
            return True
        drain_seconds(0.5)
    return False


def send(text):
    os.write(fd, text.encode())


pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["HOME"] = "/work/home"
    os.environ["PI_CODING_AGENT_DIR"] = AGENT_DIR
    os.environ["PI_CHECK_MESSAGES"] = "1"
    os.chdir(PROJECT)
    os.execv(BIN, [BIN, "--relay", "--model", "stub/stub-main", "--no-session"])

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))

exit_ok = False
try:
    result["startupSeen"] = drain_until(
        lambda t: "Pi-Bolt 1.6.0" in t and "escape interrupt" in t, 90, "TUI startup banner"
    )
    if not result["startupSeen"]:
        raise RuntimeError("TUI startup banner never appeared")

    send("tui probe start\r")
    result["setupDone"] = wait_file(SETUP_FLAG, 180, "stub setup done (worker spawned + sleep 30 launched)")
    if not result["setupDone"]:
        raise RuntimeError("setup flag never appeared")

    result["supervisorBefore"] = proc_pids("pi-bolt-relay-supervisor")
    result["sleepBefore"] = proc_pids("sleep 30")
    log(f"supervisor before: {result['supervisorBefore']} sleep30 before: {result['sleepBefore']}")
    if not result["supervisorBefore"] or not result["sleepBefore"]:
        raise RuntimeError("expected live supervisor and sleep 30 before reload")

    # The footer may already have rendered the process count at
    # launch (before the setup flag was seen), and unchanged footer
    # lines are not repainted, so search the whole captured stream
    # first and only wait for a repaint if it has not appeared yet.
    footer_match = FOOTER_PROCESS_RE.search(stripped(buf))
    if not footer_match:
        drain_until(
            lambda t: FOOTER_PROCESS_RE.search(t) is not None,
            30,
            "footer shows running process count",
        )
        footer_match = FOOTER_PROCESS_RE.search(stripped(buf))
    result["footerProcessSeen"] = footer_match is not None
    result["footerProcessText"] = footer_match.group(0) if footer_match else ""
    log(f"footer process segment: seen={result['footerProcessSeen']} text={result['footerProcessText']!r}")

    send("/reload\r")
    result["reloadBannerSeen"] = drain_until(
        lambda t: "Reloaded keybindings" in t, 90, "/reload banner"
    )
    if not result["reloadBannerSeen"]:
        raise RuntimeError("/reload banner never appeared")
    with open(RELOADED_FLAG, "w") as fh:
        fh.write("reloaded\n")

    result["supervisorGoneAfterReload"] = all(
        wait_pid_gone(p, 20) for p in result["supervisorBefore"]
    )
    result["sleepGoneAfterReload"] = all(wait_pid_gone(p, 20) for p in result["sleepBefore"])
    log(
        f"after reload: supervisorGone={result['supervisorGoneAfterReload']} "
        f"sleepGone={result['sleepGoneAfterReload']}"
    )
    if not result["supervisorGoneAfterReload"]:
        raise RuntimeError("old supervisor still alive after /reload")
    if not result["sleepGoneAfterReload"]:
        raise RuntimeError("old sleep 30 job still alive after /reload")

    send("tui probe after reload\r")
    if not wait_file(AFTER_FLAG, 240, "stub after-reload sequence done"):
        raise RuntimeError("after-reload flag never appeared")
    after_text = open(AFTER_FLAG).read().strip()
    if after_text != "OK":
        raise RuntimeError(f"after-reload stub verdict was {after_text!r}, expected OK")

    result["supervisorAfterRelaunch"] = proc_pids("pi-bolt-relay-supervisor")
    log(f"supervisor after relaunch: {result['supervisorAfterRelaunch']}")
    if not result["supervisorAfterRelaunch"]:
        raise RuntimeError("no supervisor after post-reload relaunch")

    send("/quit\r")
    drain_seconds(3)
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == 0:
        os.kill(pid, signal.SIGTERM)
        time.sleep(2)
        wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        result["exitedCleanly"] = os.WEXITSTATUS(status) == 0 if os.WIFEXITED(status) else False
    if not result["exitedCleanly"]:
        raise RuntimeError(f"TUI did not exit cleanly (waitpid={wpid} status={status})")
    exit_ok = True
except Exception as exc:  # noqa: BLE001 - driver must always write results
    result["errors"].append(str(exc))
    log(f"[error] {exc}")
finally:
    if not exit_ok:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
    with open(RESULT_PATH, "w") as fh:
        json.dump(result, fh, indent=2)
    log(f"driver done exit_ok={exit_ok} result={RESULT_PATH}")

sys.exit(0 if exit_ok else 1)
