"""Attach a private terminal, then replace this process with the macOS sandbox."""

import fcntl
import os
import select
import signal
import struct
import sys
import termios
import time


def probe_wasd(master, owner):
    # Only this relay can attest to the input boundaries. The host checks
    # the visible contents of each frame in the unmodified output stream.
    def send(key):
        try:
            flags = termios.tcgetattr(master)[3]
            if flags & (termios.ECHO | termios.ICANON) or os.getppid() != owner:
                return False
            return os.write(master, key) == 1
        except (OSError, termios.error):
            return False

    limit = 128 * 1024
    offset = 0
    before_d = deadline = None
    while offset < limit:
        if deadline is not None:
            wait = max(0, deadline - time.monotonic())
            if not select.select([master], [], [], wait)[0]:
                deadline = None
                if before_d is None:
                    before_d = offset
                    if send(b"d"):
                        deadline = time.monotonic() + 0.35
                elif send(b"q"):
                    os.write(3, f"{before_d} {offset}\n".encode("ascii"))
                # Once finished or refused, just drain the remaining bytes.
                continue
        chunk = os.read(master, min(8192, limit - offset))
        if not chunk:
            return
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
        offset += len(chunk)
        if before_d is None:
            deadline = time.monotonic() + 0.09


def relay(master, probe, owner):
    signal.alarm(7)  # Backstop beyond the longest five-second check.
    if probe:
        return probe_wasd(master, owner)
    # The default launcher never sends any input.
    while chunk := os.read(master, 8192):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()


def main():
    # Rust supplies the trusted relay's write-only evidence pipe as stdin.
    # Move it before allocating PTY descriptors. Neither copy reaches the game.
    if sys.argv[1:2] == ["--probe-stdin"]:
        os.dup2(0, 3, inheritable=False)
        sys.argv[1] = "--probe-wasd"
    probe = sys.argv[1:2] == ["--probe-wasd"]
    if probe:
        sys.argv.pop(1)
        os.fstat(3)  # Require the dedicated pipe before allocating PTY fds.
    owner = os.getpid()
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 100, 0, 0))
    if os.fork() == 0:
        os.close(slave)
        os.close(2)
        try:
            relay(master, probe, owner)
        finally:
            os._exit(0)

    # Keep stderr separate for diagnostics. The monitored PID becomes the
    # sandboxed interpreter and never inherits the master or either pipe.
    if probe:
        os.close(3)
    os.close(master)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.close(slave)
    sandbox = "/usr/bin/sandbox-exec"
    os.execv(sandbox, [sandbox, "-D", "TTY=" + os.ttyname(0), *sys.argv[1:]])


if __name__ == "__main__":
    main()
