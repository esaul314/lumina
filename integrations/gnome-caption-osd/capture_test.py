import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("caption_capture", Path(__file__).with_name("capture.py"))
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)


class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.sinks = [{"name": "speaker", "monitor_source": "speaker.monitor"}]
        self.sources = [{"name": "speaker.monitor", "monitor_source": "speaker"},
                        {"name": "microphone", "monitor_source": None}]

    def selected(self):
        return capture.select_monitor("speaker", self.sinks, self.sources)

    def test_selects_reciprocal_monitor(self):
        self.assertEqual(self.selected(), "speaker.monitor")

    def test_missing_sink(self):
        self.sinks.clear()
        with self.assertRaises(ValueError):
            self.selected()

    def test_duplicate_sink(self):
        self.sinks *= 2
        with self.assertRaises(ValueError):
            self.selected()

    def test_microphone_rejected(self):
        self.sinks[0]["monitor_source"] = "microphone"
        with self.assertRaises(ValueError):
            self.selected()

    def test_wrong_monitor_owner(self):
        self.sources[0]["monitor_source"] = "other"
        with self.assertRaises(ValueError):
            self.selected()

    def test_duplicate_monitor(self):
        self.sources.append(dict(self.sources[0]))
        with self.assertRaises(ValueError):
            self.selected()

    def test_default_source_alias_rejected(self):
        self.sinks[0]["monitor_source"] = "@DEFAULT_SOURCE@"
        with self.assertRaises(ValueError):
            self.selected()

    def test_control_characters_rejected(self):
        self.sinks[0]["monitor_source"] = "speaker.monitor\nother"
        with self.assertRaises(ValueError):
            self.selected()

    def test_invalid_inventory_rejected(self):
        with self.assertRaises(ValueError):
            capture.select_monitor("speaker", {}, [])

    def test_exec_uses_only_validated_monitor_and_fixed_format(self):
        values = iter(["speaker\n", json.dumps(self.sinks), json.dumps(self.sources)])
        with mock.patch.object(capture, "lookup", side_effect=lambda *args: next(values)), \
             mock.patch.object(capture.os, "execv") as execute:
            capture.main()
        execute.assert_called_once_with(capture.PAREC, [capture.PAREC, "--device=speaker.monitor",
                                        "--raw", "--format=s16le", "--rate=16000", "--channels=1"])

    def test_lookup_failure_never_executes_capture(self):
        with mock.patch.object(capture, "lookup", side_effect=subprocess.TimeoutExpired("pactl", 5)), \
             mock.patch.object(capture.os, "execv") as execute:
            with self.assertRaises(subprocess.TimeoutExpired):
                capture.main()
        execute.assert_not_called()


class BoundedLookupTests(unittest.TestCase):
    def invoke(self, program):
        with mock.patch.object(capture, "PACTL", sys.executable):
            return capture.lookup("-c", program)

    def test_small_real_child_succeeds(self):
        self.assertEqual(self.invoke("print('ok')"), "ok\n")

    def test_oversized_real_child_is_rejected_and_reaped(self):
        original, children = subprocess.Popen, []
        def spawn(*args, **kwargs):
            child = original(*args, **kwargs)
            children.append(child)
            return child
        with mock.patch.object(capture, "PACTL", sys.executable), \
             mock.patch.object(capture.subprocess, "Popen", side_effect=spawn):
            with self.assertRaises(ValueError):
                capture.lookup("-c", "import sys;sys.stdout.buffer.write(b'x'*1048577);sys.stdout.flush()")
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].poll())

    def test_hung_real_child_times_out_and_is_reaped(self):
        original, children = subprocess.Popen, []
        def spawn(*args, **kwargs):
            child = original(*args, **kwargs)
            children.append(child)
            return child
        with mock.patch.object(capture, "PACTL", sys.executable), \
             mock.patch.object(capture, "LOOKUP_TIMEOUT_SECONDS", 0.2), \
             mock.patch.object(capture.subprocess, "Popen", side_effect=spawn):
            with self.assertRaises(subprocess.TimeoutExpired):
                capture.lookup("-c", "import time;time.sleep(10)")
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].poll())

    def test_nonzero_real_child_is_rejected(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke("raise SystemExit(3)")


if __name__ == "__main__":
    unittest.main()
