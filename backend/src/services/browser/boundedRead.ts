// Reading a file that comes from a test repository.
//
// A repository can hold a symlink to anything on the machine that reads it
// (/dev/zero, a FIFO, a file under /proc), and fs.readFileSync follows it and
// reads until end of file, which a device never sends: the process grows until
// it is killed, and the backend's event loop is blocked meanwhile. So the path
// itself must be a regular file (a symlink is refused, never followed) and at
// most `maxBytes` are read. Bundled into the offline CLI check as well: Node
// built-ins only (contractImports.test.ts).

import * as fs from 'fs';

// Windows has neither flag; the lstat below is the check there.
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// A FIFO swapped in after the lstat would block the open without it.
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/** The UTF-8 text of a regular file of at most `maxBytes`; null for a missing file, a link, a device, a folder, a larger file or an unreadable one. */
export function readRegularFile(file: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}
