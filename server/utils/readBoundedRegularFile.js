// @ts-check
const fs = require('node:fs');
const path = require('node:path');

/** Synchronous, bounded no-follow observation of one regular single-link file.
 * Metadata checks detect ordinary replacement/change, not byte-identical ABA
 * or an uncooperative writer whose changes evade filesystem timestamps.
 * @param {string} filePath
 * @param {{maxBytes:number,fsImpl?:typeof fs,allowMissing?:boolean}} options
 * @returns {Buffer | null}
 */
function readBoundedRegularFile(filePath, {maxBytes,fsImpl=fs,allowMissing=false}) {
  const flags = fsImpl.constants;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || typeof flags.O_NOFOLLOW !== 'number'
    || typeof flags.O_NONBLOCK !== 'number') throw new Error('Bounded file unavailable.');
  /** @param {import('node:fs').BigIntStats} stat */
  const stamp = stat => [stat.dev,stat.ino,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
  /** @param {import('node:fs').BigIntStats} stat */
  const valid = stat => stat.isFile() && stat.nlink === 1n && stat.size >= 0n && stat.size <= BigInt(maxBytes);
  let fd;
  try {
    let before;
    try { before=fsImpl.lstatSync(filePath,{bigint:true}); }
    catch (error) {
      if (!allowMissing || !error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
      const parent=fsImpl.lstatSync(path.dirname(filePath),{bigint:true});
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Bounded file unavailable.');
      return null;
    }
    if (!valid(before)) throw new Error('Bounded file unavailable.');
    fd=fsImpl.openSync(filePath,flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    const opened=fsImpl.fstatSync(fd,{bigint:true});
    if (!valid(opened) || stamp(before)!==stamp(opened)) throw new Error('Bounded file unavailable.');
    const bytes=Buffer.alloc(Number(opened.size)+1);
    let length=0, count;
    do { count=fsImpl.readSync(fd,bytes,length,bytes.length-length,null);length+=count; }
    while (count && length<bytes.length);
    if (length!==Number(opened.size)) throw new Error('Bounded file unavailable.');
    const after=fsImpl.fstatSync(fd,{bigint:true}), pathAfter=fsImpl.lstatSync(filePath,{bigint:true});
    if (!valid(after) || !valid(pathAfter) || stamp(opened)!==stamp(after) || stamp(after)!==stamp(pathAfter)) {
      throw new Error('Bounded file unavailable.');
    }
    return bytes.subarray(0,length);
  } finally { if (fd !== undefined) fsImpl.closeSync(fd); }
}

module.exports = { readBoundedRegularFile };
