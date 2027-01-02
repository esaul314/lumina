import importlib.util
import io
from pathlib import Path
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("caption_display", Path(__file__).with_name("display.py"))
display = importlib.util.module_from_spec(spec)
spec.loader.exec_module(display)


class DisplayTests(unittest.TestCase):
    def run_stream(self, payload):
        shown, cleared = [], []
        display.display(io.BytesIO(payload), lambda text: shown.append(text) or True,
                        lambda: cleared.append(True))
        return shown, cleared

    def test_replaces_snapshots_and_clears_on_done(self):
        shown, cleared = self.run_stream(b'{"type":"ready"}\n{"type":"caption","text":"one"}\n{"type":"caption","text":"two"}\n{"type":"done"}\n')
        self.assertEqual(shown, ["Captions ready", "one", "two"])
        self.assertEqual(cleared, [True])

    def assert_fails_and_clears(self, payload):
        shown, cleared = [], []
        with self.assertRaises(ValueError):
            display.display(io.BytesIO(payload), lambda text: shown.append(text) or True, lambda: cleared.append(True))
        self.assertEqual(cleared, [True])

    def test_incomplete_stream_fails_and_clears(self):
        self.assert_fails_and_clears(b'{"type":"ready"}\n')

    def test_caption_before_ready_fails_and_clears(self):
        self.assert_fails_and_clears(b'{"type":"caption","text":"one"}\n')

    def test_worker_error_fails_and_clears(self):
        self.assert_fails_and_clears(b'{"type":"ready"}\n{"type":"error"}\n')

    def test_malformed_and_overlong_frames_fail_and_clear(self):
        self.assert_fails_and_clears(b'not-json\n')
        self.assert_fails_and_clears(b"x" * (display.MAX_LINE_BYTES + 1))

    def test_rejected_nonempty_caption_fails_and_clears(self):
        cleared = []
        with self.assertRaises(RuntimeError):
            display.display(io.BytesIO(b'{"type":"ready"}\n{"type":"caption","text":"one"}\n{"type":"done"}\n'),
                            lambda text: text == "Captions ready", lambda: cleared.append(True))
        self.assertEqual(cleared, [True])

    def test_empty_caption_may_be_rejected_as_clear(self):
        shown, cleared = [], []
        def show(text):
            shown.append(text)
            return text == "Captions ready"
        display.display(io.BytesIO(b'{"type":"ready"}\n{"type":"caption","text":""}\n{"type":"done"}\n'),
                        show, lambda: cleared.append(True))
        self.assertEqual(shown, ["Captions ready", ""])
        self.assertEqual(cleared, [True])

    def test_whitespace_caption_may_be_rejected_as_clear(self):
        cleared = []
        display.display(io.BytesIO(b'{"type":"ready"}\n{"type":"caption","text":"  "}\n{"type":"done"}\n'),
                        lambda text: text == "Captions ready", lambda: cleared.append(True))
        self.assertEqual(cleared, [True])

    def test_display_error_still_clears(self):
        cleared = []
        def fail(_):
            raise RuntimeError("display failed")
        with self.assertRaises(RuntimeError):
            display.display(io.BytesIO(b'{"type":"ready"}\n{"type":"caption","text":"one"}\n'),
                            fail, lambda: cleared.append(True))
        self.assertEqual(cleared, [True])


class OsdTests(unittest.TestCase):
    def test_control_characters_are_replaced_and_output_is_bounded(self):
        self.assertEqual(display.caption_line("a\nb\x1bc\u0085d"), b"a b c d\n")
        self.assertEqual(display.caption_line("😀" * 500), ("😀" * 160).encode() + b"\n")

    def test_ready_caption_done_writes_one_line_and_terminates_child(self):
        process = mock.Mock()
        process.stdin.fileno.return_value = 42
        process.poll.return_value = None
        process.wait.return_value = -15
        payload = io.BytesIO(b'{"type":"ready"}\n{"type":"caption","text":"hello\\nworld"}\n{"type":"done"}\n')
        with mock.patch.object(display.subprocess, "Popen", return_value=process), \
             mock.patch.object(display.os, "set_blocking"), \
             mock.patch.object(display.os, "write", side_effect=lambda fd, data: len(data)) as write, \
             mock.patch.object(display.sys, "stdin", mock.Mock(buffer=payload)):
            display.main()
        self.assertEqual(write.call_args_list, [mock.call(42, b"Captions ready\n"), mock.call(42, b"hello world\n")])
        process.stdin.close.assert_called_once()
        process.terminate.assert_called_once()
        process.wait.assert_called_once_with(timeout=2)

    def test_disconnect_and_backpressure_clean_up_child(self):
        for payload, failure in ((b'{"type":"ready"}\n', ValueError),
                                 (b'{"type":"ready"}\n{"type":"caption","text":"x"}\n', BlockingIOError)):
            with self.subTest(failure=failure):
                process = mock.Mock()
                process.stdin.fileno.return_value = 42
                process.poll.return_value = None
                with mock.patch.object(display.subprocess, "Popen", return_value=process), \
                     mock.patch.object(display.os, "set_blocking"), \
                     mock.patch.object(display.os, "write", side_effect=(lambda fd, data: len(data)) if failure is ValueError else BlockingIOError), \
                     mock.patch.object(display.sys, "stdin", mock.Mock(buffer=io.BytesIO(payload))):
                    with self.assertRaises(failure):
                        display.main()
                process.terminate.assert_called_once()
                process.stdin.close.assert_called_once()

    def test_process_that_ignores_termination_is_killed(self):
        process = mock.Mock()
        process.stdin.fileno.return_value = 42
        process.poll.return_value = None
        process.wait.side_effect = [display.subprocess.TimeoutExpired("osd_cat", 2), -9]
        payload = io.BytesIO(b'{"type":"ready"}\n{"type":"done"}\n')
        with mock.patch.object(display.subprocess, "Popen", return_value=process), \
             mock.patch.object(display.os, "set_blocking"), \
             mock.patch.object(display.os, "write", side_effect=lambda fd, data: len(data)), \
             mock.patch.object(display.sys, "stdin", mock.Mock(buffer=payload)):
            display.main()
        process.kill.assert_called_once()
        self.assertEqual(process.wait.call_count, 2)


if __name__ == "__main__":
    unittest.main()
