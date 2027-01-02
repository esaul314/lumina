#!/usr/bin/env python3
"""Explicitly stream only the default playback monitor as raw 16-kHz PCM."""
import json
import os
import selectors
import subprocess
import sys
import time

PACTL = "/usr/bin/pactl"
PAREC = "/usr/bin/parec"
MAX_LOOKUP_BYTES = 1048576
LOOKUP_TIMEOUT_SECONDS = 5


def select_monitor(default, sinks, sources):
    """Require an unambiguous sink and a source that points back to that sink."""
    if not isinstance(default, str) or not default or any(ord(c) < 32 for c in default):
        raise ValueError("invalid default sink")
    if not isinstance(sinks, list) or not isinstance(sources, list):
        raise ValueError("invalid audio inventory")
    matches = [s for s in sinks if isinstance(s, dict) and s.get("name") == default]
    if len(matches) != 1:
        raise ValueError("default sink unavailable or ambiguous")
    monitor = matches[0].get("monitor_source")
    if (not isinstance(monitor, str) or not monitor or monitor.startswith("@")
            or any(ord(c) < 32 for c in monitor)):
        raise ValueError("invalid playback monitor")
    matches = [s for s in sources if isinstance(s, dict)
               and s.get("name") == monitor and s.get("monitor_source") == default]
    if len(matches) != 1:
        raise ValueError("monitor unavailable or ambiguous")
    return monitor


def lookup(*args):
    """Bound actual pipe reads and elapsed time; always reap the direct child."""
    command = [PACTL, *args]
    deadline = time.monotonic() + LOOKUP_TIMEOUT_SECONDS
    data = bytearray()
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise subprocess.TimeoutExpired(command, LOOKUP_TIMEOUT_SECONDS)
                    chunk = os.read(child.stdout.fileno(),
                                    min(65536, MAX_LOOKUP_BYTES + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                    if len(data) > MAX_LOOKUP_BYTES:
                        raise ValueError("audio inventory too large")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(command, LOOKUP_TIMEOUT_SECONDS)
            status = child.wait(timeout=remaining)
            if status:
                raise subprocess.CalledProcessError(status, command)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()
    return data.decode("utf-8", errors="strict")


def main():
    default = lookup("get-default-sink").removesuffix("\n")
    sinks = json.loads(lookup("-f", "json", "list", "sinks"))
    sources = json.loads(lookup("-f", "json", "list", "sources"))
    monitor = select_monitor(default, sinks, sources)
    # Replace this process; the owning session must verify disconnect cleanup.
    os.execv(PAREC, [PAREC, "--device=" + monitor, "--raw", "--format=s16le",
                     "--rate=16000", "--channels=1"])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError):
        print("Playback monitor unavailable; no capture started.", file=sys.stderr)
        sys.exit(1)
