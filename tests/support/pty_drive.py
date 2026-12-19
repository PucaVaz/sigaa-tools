"""Run a command on a fresh pseudo-terminal and answer its prompts.

Node has no pty API, so the TS tests borrow Python's. Reads one JSON request
from stdin: {"argv": [...], "env": {...}, "answers": [[prompt, text], ...]}.
Each answer is typed as soon as its prompt appears, the way a paste or a fast
typist would. Prints {"status": int, "transcript": str} as JSON.
"""
import json
import os
import pty
import select
import subprocess
import sys
import time

TIMEOUT_SECONDS = 120
POLL_SECONDS = 0.2


def main() -> None:
    request = json.load(sys.stdin)
    master, slave = pty.openpty()
    child = subprocess.Popen(
        request["argv"], stdin=slave, stdout=slave, stderr=slave, env=request["env"],
        preexec_fn=lambda: os.login_tty(slave), close_fds=True,
    )
    os.close(slave)
    transcript = b""
    pending = [(prompt.encode(), text.encode()) for prompt, text in request["answers"]]
    searched = 0
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], POLL_SECONDS)
        if not ready:
            if child.poll() is not None:
                break
            continue
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        transcript += chunk
        if pending and pending[0][0] in transcript[searched:]:
            searched = transcript.index(pending[0][0], searched) + len(pending[0][0])
            os.write(master, pending.pop(0)[1] + b"\n")
    else:
        child.kill()
    status = child.wait(timeout=TIMEOUT_SECONDS)
    os.close(master)
    json.dump({"status": status, "transcript": transcript.decode("utf-8", "replace")}, sys.stdout)


main()
