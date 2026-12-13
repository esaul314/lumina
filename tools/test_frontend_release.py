import fcntl
from functools import partial
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import tempfile
import subprocess
import sys
from threading import Thread
import unittest
from unittest.mock import patch

from frontend_release import digest, http_verifier, index_metadata, publish, valid_selector


class FrontendPublicationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='lumina-publish-test-')
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.source, self.target = root / 'source', root / 'target'
        for path in (self.source, self.target):
            (path / 'assets').mkdir(parents=True)
        self.old = b'<html>existing index</html>'
        self.new = b'<script src="/assets/app-ABCDEFGH.js"></script><link href="/assets/site-ABCDEFGH.css">'
        (self.target / 'index.html').write_bytes(self.old)
        (self.target / 'assets' / 'old-ABCDEFGH.js').write_bytes(b'old asset')
        (self.source / 'index.html').write_bytes(self.new)
        (self.source / 'assets' / 'app-ABCDEFGH.js').write_bytes(b'new javascript')
        (self.source / 'assets' / 'site-ABCDEFGH.css').write_bytes(b'new css')
        self.expected = digest(self.old)

    def test_publishes_assets_before_index_and_keeps_old_assets(self):
        calls = []

        def verify(index, assets):
            calls.append(index)
            self.assertEqual((self.target / 'index.html').read_bytes(), index)
            for name, data in assets.items():
                self.assertEqual((self.target / 'assets' / name).read_bytes(), data)

        self.assertEqual(publish(self.source, self.target, self.expected, verify), digest(self.new))
        self.assertEqual(calls, [self.old, self.new])
        self.assertEqual((self.target / 'assets' / 'old-ABCDEFGH.js').read_bytes(), b'old asset')
        self.assertFalse(list(self.target.glob('.lumina-*')))
        self.assertFalse(list((self.target / 'assets').glob('.lumina-*')))

    def test_index_access_metadata_survives_publish_and_rollback(self):
        index = self.target / 'index.html'
        os.chmod(index, 0o640)
        os.setxattr(index, 'user.lumina-test', b'preserve')
        before = index_metadata(index)
        publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual(index_metadata(index), before)

        index.write_bytes(self.old)
        def fail_after_switch(_index, assets):
            if assets:
                raise OSError('readback failed')
        with self.assertRaisesRegex(OSError, 'readback failed'):
            publish(self.source, self.target, self.expected, fail_after_switch)
        self.assertEqual(index.read_bytes(), self.old)
        self.assertEqual(index_metadata(index), before)

    def test_metadata_copy_failure_preserves_index(self):
        index = self.target / 'index.html'
        os.setxattr(index, 'user.lumina-test', b'preserve')
        before = index_metadata(index)
        with patch('frontend_release.os.setxattr', side_effect=PermissionError('denied')):
            with self.assertRaises(PermissionError):
                publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual(index.read_bytes(), self.old)
        self.assertEqual(index_metadata(index), before)

    def test_changed_index_refuses_without_copying_assets(self):
        with self.assertRaisesRegex(ValueError, 'Target index changed'):
            publish(self.source, self.target, '0' * 64, lambda *_: self.fail('not reached'))
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)
        self.assertEqual(len(list((self.target / 'assets').iterdir())), 1)

    def test_collision_refuses_without_overwriting(self):
        collision = self.target / 'assets' / 'site-ABCDEFGH.css'
        collision.write_bytes(b'different bytes')
        with self.assertRaisesRegex(ValueError, 'Asset collision'):
            publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual(collision.read_bytes(), b'different bytes')
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)
        self.assertFalse((self.target / 'assets' / 'app-ABCDEFGH.js').exists())

    def test_readback_failure_restores_index(self):
        def verify(_index, assets):
            if assets:
                raise OSError('synthetic HTTP failure')

        with self.assertRaisesRegex(OSError, 'synthetic HTTP failure'):
            publish(self.source, self.target, self.expected, verify)
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)
        self.assertTrue((self.target / 'assets' / 'app-ABCDEFGH.js').exists())
        self.assertFalse(list(self.target.glob('.lumina-*')))

    def test_interrupt_after_index_switch_restores_index(self):
        from frontend_release import atomic_index

        def interrupt_after_switch(path, data, mode):
            atomic_index(path, data, mode)
            if data == self.new:
                raise KeyboardInterrupt()

        with patch('frontend_release.atomic_index', side_effect=interrupt_after_switch):
            with self.assertRaises(KeyboardInterrupt):
                publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)

    def test_changed_index_after_switch_is_not_overwritten(self):
        def verify(_index, assets):
            if assets:
                (self.target / 'index.html').write_bytes(b'other writer')
                raise OSError('synthetic HTTP failure')

        with self.assertRaisesRegex(RuntimeError, 'manual recovery needed'):
            publish(self.source, self.target, self.expected, verify)
        self.assertEqual((self.target / 'index.html').read_bytes(), b'other writer')

    def test_missing_referenced_asset_refuses_before_writes(self):
        (self.source / 'index.html').write_bytes(b'<script src="/assets/missing-ABCDEFGH.js"></script>')
        with self.assertRaisesRegex(ValueError, 'missing or invalid'):
            publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)

    def test_symlink_asset_is_not_followed(self):
        asset = self.source / 'assets' / 'site-ABCDEFGH.css'
        asset.unlink()
        outside = Path(self.tmp.name) / 'outside'
        outside.write_bytes(b'private data')
        asset.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, 'Not a regular file'):
            publish(self.source, self.target, self.expected, lambda *_: None)
        self.assertEqual(outside.read_bytes(), b'private data')
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)

    def test_competing_publisher_is_refused(self):
        fd = os.open(self.target, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                publish(self.source, self.target, self.expected, lambda *_: None)
        finally:
            os.close(fd)
        self.assertEqual((self.target / 'index.html').read_bytes(), self.old)

    def test_http_readback_verifies_index_and_asset(self):
        replies = {'/': self.new, '/assets/app-ABCDEFGH.js': b'new javascript'}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                body = replies[self.path]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        verify = http_verifier(f'http://127.0.0.1:{server.server_port}')
        verify(self.new, {'app-ABCDEFGH.js': b'new javascript'})
        with self.assertRaisesRegex(ValueError, 'HTTP readback differs'):
            verify(b'incorrect index', {})

    def test_published_files_are_read_back_over_loopback(self):
        class Handler(SimpleHTTPRequestHandler):
            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(self.target)))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        verify = http_verifier(f'http://127.0.0.1:{server.server_port}')
        self.assertEqual(publish(self.source, self.target, self.expected, verify), digest(self.new))

    def test_selector_requires_an_exact_existing_environment_name(self):
        source = "if (process.env.LUMINA_TEST_ONLY_GALLERY_UX === '1') return;"
        self.assertTrue(valid_selector('LUMINA_TEST_ONLY_GALLERY_UX', source))
        self.assertFalse(valid_selector('LUMINA_TEST_ONLY_GALLERY_U', source))
        self.assertFalse(valid_selector('LUMINA_TEST_ONLY_MISSING', source))

    def test_failed_build_cleans_owned_temporary_directory(self):
        from frontend_release import main
        args = ['frontend_release.py', '--target', str(self.target),
                '--expected-index', self.expected, '--commit', 'expected',
                '--url', 'http://127.0.0.1:5000',
                '--test-selector', 'LUMINA_TEST_ONLY_GALLERY_UX']
        failure = subprocess.CalledProcessError(1, ['npm'])
        with patch.object(sys, 'argv', args), patch('frontend_release.signal.signal'), \
             patch('frontend_release.subprocess.check_output', return_value='v26.13.1'), \
             patch('frontend_release.require_clean'), \
             patch('frontend_release.tempfile.tempdir', self.tmp.name), \
             patch('frontend_release.subprocess.run', side_effect=failure):
            with self.assertRaises(subprocess.CalledProcessError):
                main()
        self.assertFalse(list(Path(self.tmp.name).glob('lumina-frontend-*')))

    def test_remote_or_credentialed_readback_url_is_refused(self):
        for url in ('https://example.com', 'http://example.com', 'http://user:pass@127.0.0.1:5000'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                http_verifier(url)


if __name__ == '__main__':
    unittest.main()
