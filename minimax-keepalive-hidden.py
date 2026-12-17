# minimax-keepalive-hidden.py - windowless launcher for the MiniMax account keepalive.
#
# WHY: the same reason open-monitor-hidden.py exists -- Task Scheduler's own pwsh.exe
# spawn creates its console window VISIBLE first and only hides it once pwsh parses
# -WindowStyle Hidden (a flash that steals focus). The scheduled task executes
# pythonw.exe against this script, which spawns pwsh with CREATE_NO_WINDOW
# (0x08000000), so no window ever exists.
#
# WHAT: rotates every idle MiniMax Code profile through the MiniMax helper
# (`minimax-account.ps1 keepalive -Json`) so no refresh-token chain lapses while it
# sits unused. MiniMax rotates the refresh token on every renewal and the running app
# only rotates the LIVE account, so a switched-away profile freezes and eventually
# goes grant-dead. The helper skips the live account (the app owns that chain).
#
# OVERLAP GUARD: a MiniMax refresh token is single-use, so two keepalive runs that
# overlap spend the same token and the second one gets invalid_grant, which retires
# the whole chain. The helper locks each profile's renewal, but the guard here stops
# the overlap before it starts: a second run finds the lock file and exits loudly
# instead of rotating anything.
#
# LOG: every byte of this log is written by THIS process through one handle opened
# with O_APPEND. The helper's output comes back over a PIPE and is copied into that
# handle here, because a child process that inherits a file handle writes at the
# handle's old position and silently wipes out anything another process appended in
# the meantime -- which is how a guard message could be erased by the very run it
# was warning about. One writer, one appending handle, no lost lines.
#
# CONFIG: read from apps/api/.env -- the SAME file the monitor api uses -- so the
# helper path and its log dir have exactly one source of truth
# (SECTION_MINIMAX_HELPER / SECTION_MINIMAX_STATE).
#
# exit code = the helper's exit code. NONZERO means at least one account needs a fresh
# browser sign-in (or the helper could not run): that is the loud answer, surfaced both
# as the task's Last Result and in the log.
import datetime
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.path.join(HERE, "apps", "api", ".env")
# pythonw has no console, so a config error is written here -- a fixed, always-known
# path -- AND returned as a nonzero exit code, never swallowed.
CONFIG_ERROR_LOG = r"C:\tmp\minimax-keepalive.log"
CREATE_NO_WINDOW = 0x08000000
# a run that is still going after this long is treated as a crashed holder, so a
# stale lock from a killed task cannot block the keepalive forever.
LOCK_STALE_SEC = 15 * 60


def read_env(name):
    with open(ENV_FILE, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip()
    return None


def fail(message):
    os.makedirs(os.path.dirname(CONFIG_ERROR_LOG), exist_ok=True)
    with open(CONFIG_ERROR_LOG, "a", encoding="utf-8") as handle:
        handle.write("minimax-keepalive: " + message + "\n")
    sys.exit(1)


if not os.path.exists(ENV_FILE):
    fail("missing config " + ENV_FILE + " -- copy apps/api/.env.example to apps/api/.env")

helper = read_env("SECTION_MINIMAX_HELPER")
state = read_env("SECTION_MINIMAX_STATE")
if not helper:
    fail("SECTION_MINIMAX_HELPER is not set in " + ENV_FILE)
if not state:
    fail("SECTION_MINIMAX_STATE is not set in " + ENV_FILE)
if not os.path.exists(helper):
    fail("the helper does not exist: " + helper)

os.makedirs(state, exist_ok=True)
log_path = os.path.join(state, "minimax-keepalive.log")
lock_path = os.path.join(state, "minimax-keepalive.lock")

# ONE appending handle for the whole run. O_APPEND puts every write at the end of
# the file, so a line this run writes can never be overwritten by a line another
# run writes at the same time.
log_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o666)


def append_log(text):
    data = text.encode("utf-8")
    while data:
        data = data[os.write(log_fd, data):]


# OVERLAP GUARD. The lock file is created exclusively (O_CREAT | O_EXCL), so
# exactly one run can hold it. A holder writes its pid and start time into it.
# A leftover file from a killed run is taken over after LOCK_STALE_SEC -- loudly,
# because a stale lock means the previous run died mid-rotation.
#
# Every path that does NOT end up holding the lock exits WITHOUT rotating.
# Falling through to the rotation without the lock would be the exact overlap
# this guard exists to stop, so there is no "carry on anyway" branch here.
def acquire_lock():
    """Return True when this process holds the lock, False when someone else does."""
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        pass
    else:
        os.write(fd, ("%d\n%s\n" % (os.getpid(), datetime.datetime.now().isoformat(timespec="seconds"))).encode("utf-8"))
        os.close(fd)
        return True

    age = None
    try:
        age = time.time() - os.path.getmtime(lock_path)
    except OSError:
        age = None
    if age is not None and age > LOCK_STALE_SEC:
        append_log(
            "minimax-keepalive: taking over a stale lock at %s (%.0fs old, the holder is gone)\n"
            % (lock_path, age)
        )
        try:
            os.remove(lock_path)
        except OSError:
            pass
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            fd = None
        if fd is not None:
            os.write(fd, ("%d\n%s\n" % (os.getpid(), datetime.datetime.now().isoformat(timespec="seconds"))).encode("utf-8"))
            os.close(fd)
            return True

    append_log(
        "minimax-keepalive: another keepalive run holds %s, so this run rotates nothing "
        "(a MiniMax refresh token is single-use -- two overlapping runs would spend the "
        "same token and kill the chain)\n" % lock_path
    )
    return False


if not acquire_lock():
    sys.exit(0)

try:
    append_log("---- " + datetime.datetime.now().isoformat(timespec="seconds") + " ----\n")
    # the helper's output comes back over a pipe and is copied into the appending
    # handle by THIS process. handing the child the log handle itself would let it
    # write at the handle's old position and wipe out lines another run appended.
    proc = subprocess.Popen(
        ["pwsh", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "keepalive", "-Json"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        creationflags=CREATE_NO_WINDOW,
        cwd=HERE,
    )
    while True:
        # read1 returns whatever has arrived, so the log streams while the
        # helper is still running; read() would block until the buffer is full.
        chunk = proc.stdout.read1(4096) if hasattr(proc.stdout, "read1") else proc.stdout.read(4096)
        if not chunk:
            break
        append_log(chunk.decode("utf-8", "replace"))
    proc.stdout.close()
    exit_code = proc.wait()
finally:
    try:
        os.remove(lock_path)
    except OSError:
        pass

sys.exit(exit_code)
