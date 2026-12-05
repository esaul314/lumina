// @ts-check

const fs = require('fs');
const { randomUUID } = require('node:crypto');

/** Publish only after the complete temporary write succeeds. Exclusive
 * creation uses a hard link so another creator's target is never replaced.
 * Other replacements do not serialize read-modify-write operations.
 * @param {string} jsonPath @param {string} serialized
 * @param {typeof import('node:fs')} [fsImpl]
 * @param {{createOnly?: boolean, mode?: number}} [options]
 */
function writeAtomicFile(jsonPath, serialized, fsImpl = fs, { createOnly = false, mode = 0o600 } = {}) {
  const temporaryPath = `${jsonPath}.${randomUUID()}.tmp`;
  let ownsStage = false;
  try {
    fsImpl.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode, flag: 'wx' });
    ownsStage = true;
    if (createOnly) {
      fsImpl.linkSync(temporaryPath, jsonPath);
      fsImpl.rmSync(temporaryPath);
    } else {
      fsImpl.renameSync(temporaryPath, jsonPath);
    }
  } catch (error) {
    // Never delete an EEXIST stage owned by another writer.
    if (ownsStage || error?.code !== 'EEXIST') {
      try { fsImpl.rmSync(temporaryPath, { force: true }); } catch { /* original error wins */ }
    }
    throw error;
  }
}

module.exports = { writeAtomicFile };
