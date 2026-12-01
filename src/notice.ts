// A diagnostic line on stderr (stdout carries the CLI's JSON and the MCP protocol): a warning, a progress line. It never blocks: it goes
// through the stream, which buffers, where a raw write to a full pipe nobody reads would wait for a reader. It never ends the process: a
// failed stderr (a closed reader) is an 'error' event on the stream, dropped here for every writer, since there is nowhere left to report it.
// No imports: any module may use it.
export function notice(line: string) {
  const err = process.stderr;
  if (!err.listenerCount("error")) err.on("error", () => {});
  try { err.write(line + "\n"); } catch { /* stderr closed */ }
}
