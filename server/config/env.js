// @ts-check

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

/**
 * @typedef {Record<string, unknown>} EnvironmentEntries
 */

const rootDir = path.join(__dirname, '..', '..');
const ENV_PATH = path.join(rootDir, '.env');

// ponytail: never silently ignore a vault used by an older dotenv release.
if (process.env.DOTENV_KEY && fs.existsSync(`${ENV_PATH}.vault`)) {
  throw new Error('Encrypted .env.vault is no longer supported; migrate its values to a private .env before starting Lumina.');
}
// ponytail: retain the raw flag before dotenv can truncate a native environment value.
const inheritedOwnerRequirement = process.env.LUMINA_REQUIRE_MANUAL_OWNER;
const inheritedStoreExpectation = process.env.LUMINA_EXPECT_MANUAL_STORE;
const loadedEnvironment = dotenv.config({ path: ENV_PATH, encoding: 'utf8', override: false, fast: false, debug: false, quiet: true });
const initialOwnerRequirement = inheritedOwnerRequirement ?? loadedEnvironment?.parsed?.LUMINA_REQUIRE_MANUAL_OWNER;
const initialStoreExpectation = inheritedStoreExpectation ?? loadedEnvironment?.parsed?.LUMINA_EXPECT_MANUAL_STORE;
/** @param {unknown} error */
const isMissingFile = error => error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
// ponytail: only actual absence is an environment-only setup, not a dangling link.
let environmentMissing = false;
if (loadedEnvironment?.error && isMissingFile(loadedEnvironment.error)) {
  try { fs.lstatSync(ENV_PATH); } catch (error) { environmentMissing = isMissingFile(error); }
}
if (loadedEnvironment?.error && !environmentMissing) throw new Error('Project environment could not be read.');
const declaredOwnerSettings = {
  LUMINA_WRITER_LOCK_FILE: loadedEnvironment?.parsed?.LUMINA_WRITER_LOCK_FILE,
  LUMINA_MANUAL_FEEDS_DIR: loadedEnvironment?.parsed?.LUMINA_MANUAL_FEEDS_DIR
};

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeEnvValue(value) {
  return String(value ?? '').trim();
}

/**
 * @param {string} name
 * @param {string} [fallback]
 * @returns {string}
 */
function readEnvVar(name, fallback = '') {
  const value = process.env[name];
  return value === undefined ? fallback : normalizeEnvValue(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function serializeEnvValue(value) {
  return JSON.stringify(normalizeEnvValue(value));
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Purely replace or append one normalized environment assignment.
 *
 * @param {string} content
 * @param {string} name
 * @param {unknown} value
 * @returns {string}
 */
function upsertEnvVarInContent(content, name, value) {
  const normalizedContent = content || '';
  const line = `${name}=${serializeEnvValue(value)}`;
  const pattern = new RegExp(`^${escapeRegex(name)}=.*$`, 'm');

  if (pattern.test(normalizedContent)) {
    return normalizedContent.replace(pattern, () => line);
  }

  const trimmed = normalizedContent.trimEnd();
  return trimmed ? `${trimmed}\n${line}` : `${line}`;
}

/**
 * @param {EnvironmentEntries} entries
 * @returns {void}
 */
function persistEnvVars(entries) {
  let existing;
  try { existing = fs.lstatSync(ENV_PATH); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('Unsafe environment file.');
  // Rename needs directory permission, so retain the old file-writability check.
  if (existing) fs.accessSync(ENV_PATH, fs.constants.W_OK);
  let nextContent = existing ? fs.readFileSync(ENV_PATH, 'utf8') : '';

  const normalizedEntries = Object.entries(entries).map(([name, value]) => [name, normalizeEnvValue(value)]);
  normalizedEntries.forEach(([name, value]) => {
    nextContent = upsertEnvVarInContent(nextContent, name, value);
  });

  // ponytail: reuse the existing private, exclusive same-directory staging writer.
  require('./atomicFile.js').writeAtomicFile(ENV_PATH, `${nextContent.trimEnd()}\n`, fs, { createOnly: !existing });
  normalizedEntries.forEach(([name, value]) => { process.env[name] = value; });
}

module.exports = {
  ENV_PATH,
  declaredOwnerSettings,
  initialOwnerRequirement,
  initialStoreExpectation,
  readEnvVar,
  persistEnvVars,
  upsertEnvVarInContent
};
