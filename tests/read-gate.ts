// Holds the reads that hash a named file until a test lets them go, in this process or in a server started with --preload on this file.
// The files of AC_GATE_DIR say what to do with the file of basename <name>: <name>.hold holds its asynchronous reads until <name>.go exists.
// Recorded there: <name>.opens (one line per asynchronous open), <name>.reached (a read is held), <name>.sync (a held file was read in a
// synchronous call, which stops the event loop) and <name>.closed.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const req = createRequire(import.meta.url), fs = req("node:fs"), fsp = req("node:fs/promises");
const at = (name: string, what: string) => join(process.env.AC_GATE_DIR!, `${name}.${what}`);
const held = (path: unknown) => (typeof path === "string" && process.env.AC_GATE_DIR && fs.existsSync(at(basename(path), "hold")) ? basename(path) : null);

const { open } = fsp, { openSync, readSync, closeSync } = fs;
fsp.open = async (path: unknown, ...rest: unknown[]) => {
  const handle = await open(path, ...rest), name = held(path);
  if (!name) return handle;
  fs.appendFileSync(at(name, "opens"), "1\n");
  const read = handle.read.bind(handle), close = handle.close.bind(handle);
  handle.read = async (...args: unknown[]) => {
    if (!fs.existsSync(at(name, "go"))) {
      fs.writeFileSync(at(name, "reached"), "");
      for (const end = Date.now() + 20_000; !fs.existsSync(at(name, "go"));) {
        if (Date.now() > end) throw new Error("the read was never let go: " + name);
        await new Promise((ok) => setTimeout(ok, 10));
      }
    }
    return read(...args);
  };
  handle.close = async () => { await close(); fs.writeFileSync(at(name, "closed"), ""); };
  return handle;
};
const fds = new Map<number, string>();
fs.openSync = (path: unknown, ...rest: unknown[]) => { const fd = openSync(path, ...rest), name = held(path); if (name) fds.set(fd, name); return fd; };
fs.closeSync = (fd: number) => { fds.delete(fd); return closeSync(fd); };
// a hash reads in pieces of 1 MB; a probe of a few header bytes is not one
fs.readSync = (fd: number, buf: Uint8Array, ...rest: unknown[]) => { const name = fds.get(fd); if (name && buf.length >= 1 << 20) fs.writeFileSync(at(name, "sync"), ""); return readSync(fd, buf, ...rest); };
syncBuiltinESMExports();
