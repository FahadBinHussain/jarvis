# open-monitor-hidden.py - windowless launcher for open-monitor.ps1 -NoOpen.
#
# WHY: Task Scheduler's own pwsh.exe spawn creates its console window VISIBLE first and
# only hides it once pwsh parses -WindowStyle Hidden (a flash every 2 min that steals
# user focus). Task Scheduler cannot pass CREATE_NO_WINDOW / SW_HIDE directly, so the
# scheduled task executes pythonw.exe against this script, which spawns pwsh with
# CREATE_NO_WINDOW (0x08000000). The window never exists, nothing flashes, and focus
# is never stolen.
#
# exit code = the watchdog's exit code, so the task's LastTaskResult stays truthful
# (fail loudly: a missing pwsh/script path or a failed run surfaces as a nonzero task result).
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "open-monitor.ps1")

CREATE_NO_WINDOW = 0x08000000
result = subprocess.run(
    ["pwsh", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-NoOpen"],
    creationflags=CREATE_NO_WINDOW,
    cwd=HERE,
)
sys.exit(result.returncode)
