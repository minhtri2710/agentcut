// A diagnostic line on stderr (stdout carries the CLI's JSON and the MCP protocol): a warning, a progress line. It never blocks: it goes
// through the stream, which buffers, where a raw write to a full pipe nobody reads would wait for a reader. It never ends the process: a
// failed stderr (a closed reader) is an 'error' event on the stream, dropped here for every writer, since there is nowhere left to report it.
// No imports: any module may use it.
// shortcut: on Windows a stream write to a full pipe nobody reads blocks the whole process (Node 22 and Bun 1.4.5; a write on the thread pool
// instead makes Node's exit hang on every OS), measured in diag PR #84, runs 46578222751 and 46578622267. Upgrade when Node or Bun can write a
// Windows pipe without blocking.
export function notice(line: string) {
  const err = process.stderr;
  if (!err.listenerCount("error")) err.on("error", () => {});
  try { err.write(line + "\n"); } catch { /* stderr closed */ }
}
