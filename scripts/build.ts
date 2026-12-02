// Build: (1) dist/*.js bundles for Node >= 22 (npm / npx), (2) optional single-file binary for this platform.
import { $ } from "bun";
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

rmSync("dist", { recursive: true, force: true });
const res = await Bun.build({
  entrypoints: ["src/cli.ts", "src/mcp.ts", "src/segment-worker.ts", "src/reaper.ts"],
  outdir: "dist", target: "node", format: "esm", splitting: true, minify: true, sourcemap: "linked",
  external: ["@napi-rs/canvas", "@modelcontextprotocol/sdk", "zod"],
});
if (!res.success) { console.error(res.logs); process.exit(1); }
for (const f of ["dist/cli.js", "dist/mcp.js"]) {
  const s = readFileSync(f, "utf8").replace(/^#!.*\n/, "");
  writeFileSync(f, "#!/usr/bin/env node\n" + s);
  chmodSync(f, 0o755);
}
console.log("dist:", res.outputs.map((o) => o.path.split("/").pop()).join(", "));
if (process.argv.includes("--compile")) {
  await $`bun build src/cli.ts --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile bin/agentcut`;
  // Windows: Skia's text layout reads its ICU data from icudtl.dat beside the canvas .node module or beside the exe; the binary carries the
  // module but not that file, so it ships beside the binary (without it any text the binary draws aborts it)
  if (process.platform === "win32") {
    copyFileSync(join(dirname(fileURLToPath(import.meta.resolve(`@napi-rs/canvas-win32-${process.arch}-msvc/package.json`))), "icudtl.dat"), "bin/icudtl.dat");
    console.log("binary: bin/agentcut.exe with bin/icudtl.dat beside it (MCP: `bin/agentcut mcp`)");
  } else console.log("binary: bin/agentcut (MCP: `bin/agentcut mcp`)");
}
