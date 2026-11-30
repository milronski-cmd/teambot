import fs from 'node:fs';
import path from 'node:path';

/**
 * Write a small state file so a sudden power loss or crash cannot leave it half-written or zero-filled on NTFS:
 * write to a temporary sibling file, flush it to disk (`fsyncSync`), then atomically rename it into place.
 */
export function writeAtomicSync(file: string, content: string, tmpSuffix = '.tmp'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}${tmpSuffix}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      /* virtual/in-memory filesystems may not support fsync */
    }
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}
