# Optional playback caption peers

These standalone peers are used by a separately started caption session. They
are not started by the Lumina server. `capture.py` selects the default playback
sink's monitor and streams raw 16 kHz, mono PCM; `display.py` bounds each
JSONL frame and writes replacement text to `osd_cat`. It does not impose an
idle timeout on the input stream or confirm that text was painted.
`display-launcher.sh` starts the display under the existing graphical user
manager, not in the noninteractive SSH environment.

The peers do not intentionally save a transcript. Capture includes the **whole
selected sink mix**, not a single application, so unrelated playback may be
included. Sink selection and inventory are separate observations and can change;
inconsistent duplicate source names are not exhaustively rejected. A write to
the display pipe is not proof that text was rendered. Lock-screen
behavior, network-loss cleanup, recognition quality and latency are not assured.
Do not assume captions are private from other processes or logging systems.

## Requirements and installed layout

The display requires Python 3.9 or newer at `/usr/bin/python3`, a working
`osd_cat`, a graphical X display, and a reachable systemd user manager whose
`systemd-run` supports `--user --pipe --wait --collect`. The capture peer also
needs Python 3.9 or newer, resolved as `python3` on its own PATH through
`/usr/bin/env`, and uses `/usr/bin/pactl` with JSON inventory support and
`/usr/bin/parec`. The user manager's environment supplies the display and
`osd_cat` lookup; its optional
`CAPTION_OSD_EXECUTABLE` is a trusted local executable override. The launcher
sets no explicit memory, swap or task limits.

For manual installation, place `display.py` at the readable path
`~/.local/libexec/luminatus-caption-display-v1.py`, the executable launcher at
`~/.local/bin/luminatus-caption-display-v1`, and the executable capture peer at
`~/.local/bin/luminatus-caption-capture-v1`. These files are not installed
automatically. Running the launcher directly from this checkout is not equivalent.

## Tests

From the repository root:

```sh
python3 -B -m unittest discover -s integrations/gnome-caption-osd -p '*_test.py'
```

These tests use fictional inputs and subprocess fixtures, not live audio or a
real display. They do not exercise the shell launcher, are separate from the
normal npm suite, and do not establish end-to-end rendering, lock-screen
behavior or cleanup after network loss.
