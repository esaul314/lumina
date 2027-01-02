#!/usr/bin/env python3
"""Display one explicitly started caption JSONL stream with osd_cat."""
import json
import os
import subprocess
import sys

MAX_LINE_BYTES = 8192


def display(stream, show, clear):
    """Show replacement snapshots; always clear on EOF, failure or completion."""
    ready = False
    try:
        while True:
            line = stream.readline(MAX_LINE_BYTES + 1)
            if not line:
                raise ValueError("caption stream ended without completion")
            if len(line) > MAX_LINE_BYTES or not line.endswith(b"\n"):
                raise ValueError("invalid caption frame")
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("invalid caption event")
            kind = event.get("type")
            if kind == "ready" and not ready:
                if not show("Captions ready"):
                    raise RuntimeError("caption display rejected")
                ready = True
            elif kind == "caption" and ready and isinstance(event.get("text"), str):
                text = event["text"]
                if not show(text) and text.strip():
                    raise RuntimeError("caption display rejected")
            elif kind == "done" and ready:
                return
            else:
                raise ValueError("caption stream failed or has invalid order")
    finally:
        clear()


def caption_line(text):
    """One bounded plain-text snapshot for the existing one-line OSD."""
    return "".join(" " if ord(c) < 32 or 127 <= ord(c) <= 159 else c
                   for c in text)[:160].encode("utf-8") + b"\n"


def main():
    osd = subprocess.Popen(
        [os.environ.get("CAPTION_OSD_EXECUTABLE", "osd_cat"),
         "--lines=1", "--delay=2", "--pos=bottom", "--align=center"],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    assert osd.stdin is not None
    try:
        os.set_blocking(osd.stdin.fileno(), False)
    except Exception:
        osd.kill()
        osd.wait(timeout=2)
        raise

    def show(text):
        if osd.poll() is not None:
            raise RuntimeError("caption display exited")
        payload = caption_line(text)
        if os.write(osd.stdin.fileno(), payload) != len(payload):
            raise RuntimeError("caption display write incomplete")
        return True

    def clear():
        osd.stdin.close()
        already_exited = osd.poll() is not None
        if not already_exited:
            try:
                osd.terminate()
            except ProcessLookupError:
                already_exited = True
        try:
            status = osd.wait(timeout=2)
        except subprocess.TimeoutExpired:
            osd.kill()
            status = osd.wait(timeout=2)
        if already_exited and status:
            raise RuntimeError("caption display exited")

    display(sys.stdin.buffer, show, clear)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Caption display unavailable or stream failed.", file=sys.stderr)
        sys.exit(1)
