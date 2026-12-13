#!/usr/bin/env python3
"""Build, test and publish a Vite frontend without replacing live data."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import tempfile
from html.parser import HTMLParser
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular_bytes(path):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f'Not a regular file: {path}')
    return path.read_bytes()


def directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f'Not a directory: {path}')


class AssetReferences(HTMLParser):
    def __init__(self):
        super().__init__()
        self.names = set()

    def handle_starttag(self, _tag, attrs):
        for key, value in attrs:
            if key in ('src', 'href') and value and value.startswith('/assets/'):
                self.names.add(value.removeprefix('/assets/'))


def read_build(source):
    directory(source)
    if {p.name for p in source.iterdir()} != {'index.html', 'assets'}:
        raise ValueError('Unsupported build layout')
    assets_dir = source / 'assets'
    directory(assets_dir)
    assets = {}
    for path in assets_dir.iterdir():
        if not re.fullmatch(r'[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+', path.name):
            raise ValueError(f'Asset is not content-named: {path.name}')
        assets[path.name] = regular_bytes(path)
    index = regular_bytes(source / 'index.html')
    refs = AssetReferences()
    refs.feed(index.decode('utf-8'))
    if not refs.names or not any(name.endswith('.js') for name in refs.names) or not refs.names <= assets.keys():
        raise ValueError('Index refers to missing or invalid assets')
    return index, assets


def attributes(path_or_fd):
    return {name: os.getxattr(path_or_fd, name) for name in os.listxattr(path_or_fd)}


def index_metadata(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('Target index must be a single-link regular file')
    return info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode), attributes(path)


def atomic_index(path, data, metadata):
    uid, gid, mode, wanted = metadata
    fd, temporary = tempfile.mkstemp(prefix='.lumina-index-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            current = os.fstat(stream.fileno())
            if (current.st_uid, current.st_gid) != (uid, gid):
                os.fchown(stream.fileno(), uid, gid)
            os.fchmod(stream.fileno(), mode)
            actual = attributes(stream.fileno())
            for name in actual.keys() - wanted.keys():
                os.removexattr(stream.fileno(), name)
            for name, value in wanted.items():
                if actual.get(name) != value:
                    os.setxattr(stream.fileno(), name, value)
            current = os.fstat(stream.fileno())
            if (current.st_uid, current.st_gid, stat.S_IMODE(current.st_mode), attributes(stream.fileno())) != metadata:
                raise ValueError('Could not preserve target index metadata')
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def add_asset(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.lumina-asset-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            if regular_bytes(path) != data:
                raise ValueError(f'Asset collision: {path.name}')
    finally:
        os.unlink(temporary)


def publish(source, target, expected_index, verify):
    index, assets = read_build(source)
    directory(target)
    directory(target / 'assets')
    if source.resolve() == target.resolve():
        raise ValueError('Build and target must differ')
    fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        target_index = target / 'index.html'
        old = regular_bytes(target_index)
        metadata = index_metadata(target_index)
        identity = target_index.lstat()
        if digest(old) != expected_index:
            raise ValueError('Target index changed')
        if old == index:
            raise ValueError('Build does not change the index')
        verify(old, {})
        for name, data in assets.items():
            destination = target / 'assets' / name
            if os.path.lexists(destination) and regular_bytes(destination) != data:
                raise ValueError(f'Asset collision: {name}')
        for name, data in assets.items():
            destination = target / 'assets' / name
            if not os.path.lexists(destination):
                add_asset(destination, data)
            if regular_bytes(destination) != data:
                raise ValueError(f'Asset verification failed: {name}')
        current = target_index.lstat()
        if (current.st_dev, current.st_ino) != (identity.st_dev, identity.st_ino) or index_metadata(target_index) != metadata or digest(regular_bytes(target_index)) != expected_index:
            raise ValueError('Target index changed before switch')
        try:
            atomic_index(target_index, index, metadata)
            verify(index, assets)
        except BaseException as error:
            try:
                current = regular_bytes(target_index)
                current_metadata = index_metadata(target_index)
            except (OSError, ValueError) as changed:
                raise RuntimeError('Verification failed and index is unavailable; manual recovery needed') from changed
            if current not in (old, index) or current_metadata != metadata:
                raise RuntimeError('Verification failed and index changed; manual recovery needed') from error
            if current == index:
                atomic_index(target_index, old, metadata)
                try:
                    verify(old, {})
                except Exception as rollback_error:
                    raise RuntimeError('Prior index restored but HTTP readback failed') from rollback_error
            raise
        return digest(index)
    finally:
        os.close(fd)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def http_verifier(base):
    url = urlsplit(base)
    if url.scheme != 'http' or url.hostname not in ('127.0.0.1', '::1') or url.username or url.password or url.path not in ('', '/') or url.query or url.fragment:
        raise ValueError('Readback URL must be a loopback HTTP origin')
    origin = base.rstrip('/')
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def verify(index, assets):
        for path, expected in [('/', index), *((f'/assets/{name}', data) for name, data in assets.items())]:
            with opener.open(Request(origin + path, headers={'Cache-Control': 'no-cache'}), timeout=5) as response:
                if response.read(len(expected) + 1) != expected:
                    raise ValueError(f'HTTP readback differs: {path}')
    return verify


def valid_selector(selector, test_source):
    return bool(re.fullmatch(r'LUMINA_TEST_ONLY_[A-Z0-9_]+', selector)
                and re.search(r'\bprocess\.env\.' + re.escape(selector) + r'\s*===\s*[\'"]1[\'"]', test_source))


def require_clean(root, commit):
    actual = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
    status = subprocess.check_output(['git', 'status', '--porcelain=v1', '--untracked-files=normal'], cwd=root, text=True)
    if actual != commit or status:
        raise ValueError('Source commit changed or worktree is not clean')


def main():
    def stop(_signum, _frame):
        raise KeyboardInterrupt('Frontend release interrupted')

    signal.signal(signal.SIGTERM, stop)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, required=True)
    parser.add_argument('--expected-index', required=True, help='SHA-256 of the current served index')
    parser.add_argument('--commit', required=True, help='Exact clean source commit')
    parser.add_argument('--url', required=True, help='Loopback HTTP origin of the running service')
    parser.add_argument('--test-selector', required=True, help='Existing LUMINA_TEST_ONLY_* browser selector')
    parser.add_argument('--timeout', type=int, default=180, help='Seconds allowed for each build or browser test')
    args = parser.parse_args()
    if not 1 <= args.timeout <= 3600:
        raise ValueError('Timeout must be between 1 and 3600 seconds')
    root = Path(__file__).resolve().parent.parent
    if not re.fullmatch(r'[a-f0-9]{64}', args.expected_index):
        raise ValueError('Expected index must be a SHA-256 digest')
    if not valid_selector(args.test_selector, (root / 'test_slideshow.js').read_text()):
        raise ValueError('Unknown browser-test selector')
    node = subprocess.check_output(['node', '--version'], text=True).strip().removeprefix('v')
    if node != (root / '.nvmrc').read_text().strip().removeprefix('v'):
        raise ValueError('Use the project-pinned Node version')
    package = json.loads((root / 'package.json').read_text())
    lock = json.loads((root / 'package-lock.json').read_text())
    if package['version'] != lock['version'] or package['version'] != lock['packages']['']['version']:
        raise ValueError('Package and lock versions differ')
    verify = http_verifier(args.url)
    if not shutil.rmtree.avoids_symlink_attacks:
        raise ValueError('Safe temporary directory cleanup is unavailable')
    require_clean(root, args.commit)
    with tempfile.TemporaryDirectory(prefix='lumina-frontend-') as temporary:
        build = Path(temporary) / 'dist'
        subprocess.run(['npm', 'run', 'build', '--prefix', 'client', '--', '--outDir', str(build)], cwd=root, check=True, timeout=args.timeout)
        env = {k: v for k, v in os.environ.items() if not k.startswith('LUMINA_')}
        for key in ('LUMINA_CHROMIUM_PATH', 'LUMINA_TEST_CLOCK_LEAD_MS'):
            if key in os.environ:
                env[key] = os.environ[key]
        env.update({args.test_selector: '1', 'LUMINA_TEST_DIST': str(build)})
        subprocess.run(['node', 'test_slideshow.js'], cwd=root, env=env, check=True, timeout=args.timeout)
        require_clean(root, args.commit)
        result = publish(build, args.target, args.expected_index, verify)
    print(f'Published frontend {package["version"]}; index SHA-256 {result}')


if __name__ == '__main__':
    main()
