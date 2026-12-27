"""Attach a private terminal, then replace this process with the macOS sandbox."""

import fcntl
import os
import signal
import struct
import sys
import termios


def relay(master):
    # No input from the owner and no terminal emulator. Forward bytes only to
    # the host's metered pipe. Closing the slave normally ends the read.
    signal.alarm(7)  # Backstop beyond the longest five-second check.
    while chunk := os.read(master, 8192):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()


def main():
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 100, 0, 0))
    if os.fork() == 0:
        os.close(slave)
        os.close(2)
        try:
            relay(master)
        finally:
            os._exit(0)

    # Keep stderr separate for diagnostics. The monitored PID becomes the
    # sandboxed interpreter and never inherits the master or the output pipe.
    os.close(master)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.close(slave)
    sandbox = "/usr/bin/sandbox-exec"
    os.execv(sandbox, [sandbox, "-D", "TTY=" + os.ttyname(0), *sys.argv[1:]])


if __name__ == "__main__":
    main()
