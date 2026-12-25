// @ts-check

const fs = require('fs');
const { randomBytes, randomUUID } = require('node:crypto');

// A process-local write generation is an observation, not an inter-process lock.
let mutationGeneration = randomBytes(32).toString('hex');
const getMutationGeneration = () => mutationGeneration;
const invalidateMutationGeneration = () => { mutationGeneration = randomBytes(32).toString('hex'); };

/** Publish only after the complete temporary write succeeds. Exclusive
 * creation uses a hard link so another creator's target is never replaced.
 * Other replacements do not serialize read-modify-write operations.
 * The filesystem adapter must be synchronous and non-reentrant; production uses
 * native fs. This function does not exclude independent writers.
 * @param {string} jsonPath @param {string} serialized
 * @param {typeof import('node:fs')} [fsImpl]
 * @param {{createOnly?: boolean, mode?: number}} [options]
 */
function writeAtomicFile(jsonPath, serialized, fsImpl = fs, { createOnly = false, mode = 0o600 } = {}) {
  invalidateMutationGeneration();
  const temporaryPath = `${jsonPath}.${randomUUID()}.tmp`;
  let ownsStage = false;
  let published = false;
  try {
    fsImpl.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', mode, flag: 'wx' });
    ownsStage = true;
    if (createOnly) {
      fsImpl.linkSync(temporaryPath, jsonPath);
      published = true;
      fsImpl.rmSync(temporaryPath);
    } else {
      fsImpl.renameSync(temporaryPath, jsonPath);
    }
  } catch (error) {
    // Never delete an EEXIST stage owned by another writer.
    let cleaned = false;
    if (ownsStage || error?.code !== 'EEXIST') {
      try { fsImpl.rmSync(temporaryPath, { force: true }); cleaned = true; } catch { /* original error wins */ }
    }
    // A successful second cleanup confirms this writer completed publication.
    if (published && cleaned) return;
    if (published) {
      const uncertain = new Error('Save may have been published but cleanup could not be confirmed. Do not retry until the file is inspected.');
      uncertain.code = 'PUBLICATION_UNCERTAIN';
      throw uncertain;
    }
    throw error;
  }
}

module.exports = { writeAtomicFile, getMutationGeneration, invalidateMutationGeneration };
