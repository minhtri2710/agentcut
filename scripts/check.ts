// Fast local static & architectural quality gate (`bun run check`). Zero external dependencies.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDE, guideText } from "../src/docs.ts";
import { ANIMATABLE, CAPTION_STYLES, EASINGS, EFFECT_SPECS, ENTER_EXIT, FILTER_SPECS, MASKS, MOTIONS, TRANSITIONS } from "../src/model.ts";
import { CAPTION_PRESETS, TEXT_PRESETS } from "../src/presets.ts";
import { VERSION } from "../src/version.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors: string[] = [];
const fail = (rule: string, detail: string) => errors.push(`[${rule}] ${detail}`);

// 1. The page: it builds, and reaches no node: built-in (build-ui.ts refuses that). Written first: src/ui.ts imports the file, so typecheck needs it
const ui = spawnSync(process.execPath, ["--no-install", "scripts/build-ui.ts"], { cwd: root, encoding: "utf8" });
if (ui.status !== 0) fail("ui-bundle", (ui.stdout + ui.stderr).trim());

// 2. Typecheck (backend + UI)
const tc = spawnSync(process.execPath, ["--no-install", "run", "typecheck"], { cwd: root, encoding: "utf8" });
if (tc.status !== 0) fail("typecheck", (tc.stdout + tc.stderr).trim());

// 3. AGENTS.md sync and context-budget ceiling (16 KiB truncation limit)
const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
if (agents !== GUIDE.trim() + "\n") fail("agents-sync", "AGENTS.md differs from src/docs.ts GUIDE; run `bun run docs`");
if (Buffer.byteLength(agents, "utf8") > 16384) fail("agents-size", `AGENTS.md is ${Buffer.byteLength(agents, "utf8")} bytes (limit 16384)`);

// 3b. The vocabulary topic names every value of its tables and nothing else. A line lists names separated by commas, bars or spaces; a
// parenthesised note is not a name; "slide_*" stands for every name of the table that starts "slide_", "pan_left/right" for pan_left and pan_right.
{
  const vocab = guideText("vocabulary") ?? "";
  const line = (head: string) => vocab.split("\n").find((l) => l.startsWith(`- ${head}`))?.slice(head.length + 2) ?? "";
  const stripNotes = (s: string) => { let prev; do { prev = s; s = s.replace(/\([^()]*\)/g, " "); } while (s !== prev); return s; };
  const names = (text: string, table: readonly string[]) => stripNotes(text).split(/[\s,|]+/).filter(Boolean).flatMap((w) => {
    if (w.endsWith("*")) return table.filter((n) => n.startsWith(w.slice(0, -1)));
    const [first, ...rest] = w.split("/"), stem = first.slice(0, first.lastIndexOf("_") + 1);
    return [first, ...rest.map((x) => stem + x)];
  });
  const listed = (what: string, text: string, table: readonly string[]) => {
    const got = new Set(names(text, table)), want = new Set(table);
    const missing = [...want].filter((n) => !got.has(n)), extra = [...got].filter((n) => !want.has(n));
    if (!text || missing.length || extra.length) fail("vocabulary", `${what}: ${!text ? "no line" : `missing ${missing.join(" ") || "none"}, not a name ${extra.join(" ") || "none"}`} (src/docs.ts vocabulary topic)`);
  };
  const afterColon = (head: string) => { const l = stripNotes(line(head)); return l.slice(l.indexOf(":") + 1); };
  listed("transitions", afterColon("transitions"), TRANSITIONS);
  listed("enter/exit", afterColon("enter/exit"), ENTER_EXIT);
  listed("motion", afterColon("motion"), MOTIONS);
  listed("effects", afterColon("effects"), Object.keys(EFFECT_SPECS));
  listed("filters", afterColon("filters"), Object.keys(FILTER_SPECS));
  listed("masks", afterColon("masks"), MASKS);
  listed("text presets", afterColon("text presets"), Object.keys(TEXT_PRESETS));
  listed("caption presets", afterColon("caption presets"), Object.keys(CAPTION_PRESETS));
  listed("caption styles", line("caption presets").match(/\(styles: ([^)]*)\)/)?.[1] ?? "", CAPTION_STYLES);
  const [props, easings] = afterColon("keyframes").split("; easings");
  listed("keyframes", props, ANIMATABLE);
  listed("easings", easings ?? "", EASINGS);
}

// 3c. One version: the CLI and MCP report src/version.ts, the package is published as package.json's
{
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  if (pkg !== VERSION) fail("version-sync", `package.json version ${pkg} differs from src/version.ts VERSION ${VERSION}`);
}

// 4. Zero circular value imports in src/ (src/ui too; the generated page is not source), as Bun's parser reads them: static imports, side-effect
// imports and `export ... from` re-exports, by path (type-only and dynamic imports start no cycle). The parser refuses a shebang line, so that is blanked.
const walk = (d: string): string[] => readdirSync(join(root, d), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  .flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : /\.tsx?$/.test(e.name) && e.name !== "page.gen.ts" ? [`${d}/${e.name}`] : []);
const srcFiles = walk("src");
const scanner = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
const adj = new Map<string, string[]>();
for (const f of srcFiles) {
  const s = readFileSync(join(root, f), "utf8");
  const imps = scanner[f.endsWith(".tsx") ? "tsx" : "ts"].scanImports(s.replace(/^#!.*/, ""))
    .filter((i) => i.kind === "import-statement" && /^\.\.?\//.test(i.path)).map((i) => posix.join(posix.dirname(f), i.path));
  adj.set(f, imps);
}
const state = new Map<string, number>(), stack: string[] = [];
function dfs(u: string) {
  state.set(u, 1); stack.push(u);
  for (const v of adj.get(u) ?? []) {
    if (state.get(v) === 1) fail("circular-import", [...stack.slice(stack.indexOf(v)), v].join(" -> "));
    else if (!state.get(v)) dfs(v);
  }
  stack.pop(); state.set(u, 2);
}
for (const f of srcFiles) if (!state.get(f)) dfs(f);

// 5. Architectural invariants & hygiene in src/
const SAFE_WRITE_EXEMPT = new Set(["src/safe-write.ts"]);
const SECRET_PATTERNS: [string, RegExp][] = [
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ["github-pat", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
// the names scripts/build-ui.ts substitutes, as src/ui declares them (a define it did not declare would not typecheck)
const defines = [...readFileSync(join(root, "src/ui/globals.d.ts"), "utf8").matchAll(/^declare const (__[A-Z]+__)\b/gm)].map((m) => m[1]);
const DEFINE_READ = new RegExp(`\\b(?:${defines.join("|")})\\b`);
for (const f of srcFiles) {
  const text = readFileSync(join(root, f), "utf8");
  const lines = text.split("\n");
  lines.forEach((line, idx) => {
    const loc = `${f}:${idx + 1}`;
    if (/\bBun\./.test(line)) fail("no-bun-api", `${loc} uses Bun-only API (src/ must stay Node >= 22 portable)`);
    if (new RegExp("@ts-(?:ignore|nocheck)").test(line)) fail("no-ts-suppress", `${loc} contains TypeScript suppression comment`);
    if (!SAFE_WRITE_EXEMPT.has(f) && /\b(writeFileSync|cpSync)\s*\(/.test(line))
      fail("safe-write-only", `${loc} uses raw writeFileSync/cpSync instead of safe-write.ts`);
    if (f !== "src/proc.ts" && /\bspawn\s*\(/.test(line)) fail("spawn-child-only", `${loc} starts a child process with spawn(): use spawnChild (proc.ts), which keeps it from outliving AgentCut`);
    // build-ui.ts pastes a table's whole text wherever its define name appears: only src/ui/tables.ts reads one, so each is in the bundle once
    if (f !== "src/ui/tables.ts" && f !== "src/ui/globals.d.ts" && DEFINE_READ.test(line.replace(/\/\/.*$/, ""))) fail("define-once", `${loc} reads a build-ui.ts define: import it from src/ui/tables.ts`);
    for (const [kind, re] of SECRET_PATTERNS) if (re.test(line)) fail("no-secret", `${loc} matches ${kind}`);
  });
}

if (errors.length) {
  console.error(`check failed (${errors.length} issue(s)):\n` + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log(`OK - check passed (${srcFiles.length} src modules, 0 cycles, AGENTS.md ${Buffer.byteLength(agents, "utf8")} bytes)`);
