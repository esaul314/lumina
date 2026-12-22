// @ts-check

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * Opt-in Linux process-lifetime ownership. The containing directory and lock
 * inode must remain stable and trusted; only cooperating writers are fenced.
 * No release method: stopped application work may still be in flight.
 * @param {string} lockPath
 * @param {{ existingOnly?: boolean }} [options]
 */
function acquireWriterOwnership(lockPath, { existingOnly = false } = {}) {
  if (process.platform !== 'linux' || !path.isAbsolute(lockPath) || typeof process.getuid !== 'function') {
    throw new Error('Writer ownership requires an absolute Linux lock path.');
  }
  const uid = process.getuid(), directory = fs.lstatSync(path.dirname(lockPath));
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022)) {
    throw new Error('Writer lock directory must be owned and not writable by others.');
  }
  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | (existingOnly ? 0 : fs.constants.O_CREAT);
  const fd = fs.openSync(lockPath, flags, 0o600);
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o077) || file.nlink !== 1) {
      throw new Error('Writer lock must be a private, singly linked regular file.');
    }
    // flock locks the shared open file description; retaining fd retains the lock.
    const result = spawnSync('/usr/bin/flock', ['--nonblock', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000
    });
    if (result.error || result.status !== 0) throw new Error('Writer ownership unavailable.');
    const named = fs.lstatSync(lockPath);
    if (named.dev !== file.dev || named.ino !== file.ino || named.nlink !== 1) {
      throw new Error('Writer lock identity changed during acquisition.');
    }
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  // ponytail: the kernel releases this descriptor on process exit, including SIGKILL.
}

module.exports = { acquireWriterOwnership };
