// The person's own sound folders (soundbank.ts): measured facts, reuse, search, placement on a music beat, and that nothing in a folder is written.
// Every sound here is synthesized. Run: bun tests/sounds.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { fakeBin, passThrough, realBin } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, undoLatest, until } from "./harness.ts";

const tmp = makeTmp("sounds-suite");
process.env.AGENTCUT_HOME = join(tmp, "home"); // isolated: the folder list - set before importing the API
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated: the catalogue
const api = await import("./author-api.ts");
const { buildAudio } = await import("../src/audio.ts");

const SR = 48000;
/** a mono float signal as a 16-bit wav */
function wav(path: string, x: Float32Array) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + 2 * i);
  writeFileSync(path, b);
}
let seed = 7;
const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const make = (seconds: number, f: (t: number) => number) => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => f(i / SR));
/** a sharp knock at `at` s that dies away */
const knock = (seconds: number, at: number, hz = 900) => make(seconds, (t) => (t < at ? 0 : 0.8 * Math.sin(2 * Math.PI * hz * (t - at)) * Math.exp(-(t - at) / 0.04)));
/** clicks on every beat over a quiet tone */
const beat = (seconds: number, bpm: number) => make(seconds, (t) => { const d = t % (60 / bpm); return 0.7 * noise() * Math.exp(-d / 0.02) + 0.05 * Math.sin(2 * Math.PI * 220 * t); });

const lib = join(tmp, "Âm thanh"), sub = join(lib, "Tiếng gõ");
mkdirSync(sub, { recursive: true });
wav(join(sub, "go cua.wav"), knock(1.2, 0.4));
wav(join(lib, "whoosh soft.wav"), make(2, (t) => 0.6 * noise() * Math.exp(-(((t - 1) / 0.25) ** 2))));
wav(join(lib, "nhip nhanh.wav"), beat(16, 120));
wav(join(lib, "beat loop.wav"), beat(4, 120));
wav(join(lib, "room.wav"), make(20, () => 0.1 * noise()));
wav(join(lib, "deep boom.wav"), knock(2, 0.1, 70));
ff("-i", join(sub, "go cua.wav"), "-metadata", "title=Đóng sách", join(lib, "f001.flac"));
writeFileSync(join(lib, "broken.wav"), "not a sound");
writeFileSync(join(lib, "notes.txt"), "hello");
writeFileSync(join(lib, ".hidden.wav"), "x");
const outside = join(tmp, "outside");
mkdirSync(outside);
wav(join(outside, "private.wav"), knock(1, 0.2));
symlinkSync(join(outside, "private.wav"), join(lib, "leak.wav"));
symlinkSync(sub, join(lib, "linked"));
const locked = join(lib, "locked.wav");
wav(locked, knock(1, 0.2));
chmodSync(locked, 0);
let readable = true;
try { readFileSync(locked); } catch { readable = false; } // an account or file system that ignores the mode can read it

/** every entry of a folder with its bytes' hash and change times */
const listing = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((d) => {
  const p = join(dir, d.name), name = relative(lib, p);
  if (d.isDirectory()) return listing(p);
  if (d.isSymbolicLink()) return [`${name} link`];
  const s = statSync(p);
  return [`${name} ${s.size} ${s.mtimeMs} ${p === locked && !readable ? "" : createHash("sha1").update(readFileSync(p)).digest("hex")}`];
});
const before = listing(lib);

console.log("folders");
const none = await api.sounds.find({});
check("with no folder set the search says so and how to set one", none.total === 0 && /no sound folder is set/.test((none as any).hint), none);
await api.sounds.add(lib);
await api.sounds.add(lib);
check("a folder is named once, for every project", api.sounds.folders().folders.length === 1);

const many = join(tmp, "many");
mkdirSync(many);
for (let i = 0; i < 2001; i++) writeFileSync(join(many, `${i}.txt`), "");
const tooMany = await api.sounds.add(many).then(() => "added", (e: any) => e.code);
check("a folder with more files than folder import takes is refused when named, and the list stays usable", tooMany === "too_large" && api.sounds.folders().folders.length === 1, { tooMany, folders: api.sounds.folders().folders });

const together = Array.from({ length: 6 }, (_, i) => join(tmp, "together-" + i));
for (const d of together) { mkdirSync(d); for (let i = 0; i < 200; i++) writeFileSync(join(d, i + ".txt"), ""); }
const ran = await Promise.all(together.map((d) => new Promise((done) => spawn(process.execPath, [join(import.meta.dir, "..", "src", "cli.ts"), "sounds", "add", d], { env: process.env, stdio: "ignore" }).on("close", done))));
check("folders added by several processes at once are all kept", ran.every((code) => code === 0) && api.sounds.folders().folders.length === 7, { ran, folders: api.sounds.folders().folders });
for (const d of together) await api.sounds.remove(d);

console.log("catalogue");
const all = await api.sounds.find({ limit: 100 });
const by = (name: string) => all.results.find((r: any) => r.name.endsWith(name)) as any;
check("every readable audio file is catalogued and measured", all.catalogued === (readable ? 8 : 7) && all.measured_now === all.catalogued, all);
const why = (name: string) => all.problems.find((p: any) => p.path.endsWith(name));
check("broken, unsupported, hidden and linked entries are reported with why, never dropped",
  why("broken.wav")?.status === "failed" && why("notes.txt")?.status === "unsupported" && why(".hidden.wav")?.status === "unsupported" && /outside the folder/.test(why("leak.wav")?.reason!) && /symlinked folder/.test(why("linked")?.reason!), all.problems);
check("an unreadable file is reported as failed", readable ? !!by("locked.wav") : why("locked.wav")?.status === "failed", why("locked.wav"));
const k = by("go cua.wav");
check("a knock: length, one-shot, clear hit at 0.4 s", Math.abs(k.seconds - 1.2) < 0.01 && k.kind === "one_shot" && k.hit.clear && Math.abs(k.hit.at - 0.4) <= 0.005 && k.op.op === "place_sound", k);
const ebur = (f: string) => { const r = spawnSync("ffmpeg", ["-v", "info", "-nostdin", "-i", f, "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" }); return Number(/I:\s+(-?[\d.]+)\s+LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf("Summary:")))?.[1]); };
const room = by("room.wav");
check("steady noise: a bed, its loudness as ebur128 has it, placed as music", room.kind === "bed" && Math.abs(room.lufs - ebur(join(lib, "room.wav"))) < 0.5 && !room.hit.clear && room.op.track === "music", room);
const song = by("nhip nhanh.wav"), loop = by("beat loop.wav");
check("16 s of clicks at 120 bpm is music with that tempo, 4 s of them a loop", song.kind === "music" && Math.abs(song.tempo_bpm - 120) <= 2 && loop.kind === "loop", [song, loop]);
check("low and high character come from the spectrum", by("deep boom.wav").brightness === "low" && room.brightness === "high", [by("deep boom.wav"), room.brightness]);
check("a noise swell is a one-shot", by("whoosh soft.wav").kind === "one_shot", by("whoosh soft.wav"));

console.log("search");
const names = async (o: any) => (await api.sounds.find(o)).results.map((r: any) => r.name);
check("Vietnamese words match without accents, in the name and the subfolder", (await names({ query: "tieng go" }))[0] === "Tiếng gõ/go cua.wav" && (await names({ query: "gõ cửa" }))[0] === "Tiếng gõ/go cua.wav");
const tagged = (await api.sounds.find({ query: "dong sach" })).results[0] as any;
check("a tag matches and the result says why", tagged?.name === "f001.flac" && tagged.why.some((w: string) => /tag title/.test(w)), tagged);
check("measured facts narrow the search", (await names({ kind: "music" })).join() === "nhip nhanh.wav" && (await names({ min_bpm: 110, max_bpm: 130, max_seconds: 5 })).join() === "beat loop.wav" && (await names({ brightness: "low", kind: "one_shot" })).includes("deep boom.wav"));
check("a word no name or tag holds matches nothing, and the answer says so", await api.sounds.find({ query: "elephant" }).then((r: any) => r.total === 0 && /nothing fits/.test(r.hint)));
const cut = await api.sounds.find({ limit: 2 });
check("a cut answer says how many there are", cut.shown === 2 && cut.total === all.catalogued);

console.log("place on the music's beat");
const P = join(tmp, "proj");
api.create(P, { width: 64, height: 64, fps: 10 });
await applyLatest(P, [{ op: "set_settings", loudness: null }, { op: "add_clip", track: "main", type: "color", color: "#000000", duration: 12 }, { op: "add_clip", track: "music", src: song.path!, at: 1, duration: 11 }]);
const mix = async (name: string) => {
  const p = api.openProject(P), f = await buildAudio(p.absolutized(p.load()), join(tmp, name));
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=c0", "-f", "f32le", "-ar", "48000", "-"], { maxBuffer: 1 << 27 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
};
const beats = (await api.analyze.beats(song.path!)).beats.map((t: number) => t + 1);
const alone = await mix("alone.wav"), tracksBefore = JSON.stringify(api.openProject(P).load().tracks);
const placed: any = (await applyLatest(P, [{ ...k.op, at: 3.2, on_beat: true }])).results[0];
const near = beats.reduce((b: number, x: number) => (Math.abs(x - 3.2) < Math.abs(b - 3.2) ? x : b));
check("on_beat lands on the music's nearest beat", Math.abs(placed.lands_at - near) < 1e-5 && placed.hit === "clear", { placed, near });
const both = await mix("both.wav");
let first = -1;
for (let i = 0; i < both.length; i++) if (Math.abs(both[i] - alone[i]) > 0.05) { first = i / SR; break; }
check("in the rendered mix the knock starts within 10 ms of the beat", Math.abs(first - near) <= 0.01, { first, near });
const soft: any = (await applyLatest(P, [{ op: "place_sound", src: join(lib, "whoosh soft.wav"), at: 6 }])).results[0];
check("a swell with no clear hit lands by its loudest sample", Math.abs(soft.start + soft.lead - 6) < 1e-5 && Math.abs(soft.lead - 1) < 0.25, soft);
let refused = "";
try { await applyLatest(P, [{ op: "place_sound", src: join(lib, "whoosh soft.wav"), at: 0.2 }]); } catch (e: any) { refused = e.code; }
check("a head that holds sound is not cut to make the time", refused === "out_of_range", refused);
await undoLatest(P); await undoLatest(P);
check("undo takes each placement back in one step", JSON.stringify(api.openProject(P).load().tracks) === tracksBefore);
const packed = join(tmp, "packed");
await applyLatest(P, [{ ...k.op, at: 3 }]);
await api.packageProject(P, { out: packed });
check("package_project takes a placed sound with the project", readdirSync(packed, { recursive: true }).some((f) => String(f).endsWith("go cua.wav")));

console.log("changes");
const again = await api.sounds.find({});
check("unchanged files are not measured again", again.measured_now === 0 && again.catalogued === all.catalogued, again);
check("nothing in the folder was written, renamed or moved", listing(lib).join("\n") === before.join("\n"), [before, listing(lib)]);
copyFileSync(join(outside, "private.wav"), join(lib, "added.wav"));
appendFileSync(join(lib, "deep boom.wav"), Buffer.alloc(2));
rmSync(join(lib, "beat loop.wav"));
const changed = await api.sounds.find({ limit: 100 });
check("added, changed and removed files are noticed", changed.measured_now === 2 && changed.catalogued === all.catalogued && changed.results.some((r: any) => r.name === "added.wav") && !changed.results.some((r: any) => r.name === "beat loop.wav"), changed);
await api.sounds.remove(lib);
check("a removed folder is forgotten", (await api.sounds.find({})).catalogued === 0);

console.log("a folder that is away");
// a sound library on an external disk or a share: not there, or not listable, is not the same as emptied
const disk = join(tmp, "disk"), away = join(disk, "sfx"), chaff = join(tmp, "notes-only");
mkdirSync(join(away, "sub"), { recursive: true });
mkdirSync(chaff);
for (let i = 0; i < 11; i++) writeFileSync(join(chaff, `${i}.txt`), "");
for (const n of ["one.wav", "two.wav", join("sub", "three.wav")]) wav(join(away, n), knock(0.5, 0.1));
await api.sounds.add(chaff); // its many unsupported files come first in the list
await api.sounds.add(away);
const kept = () => readdirSync(join(process.env.AGENTCUT_CACHE!, "sounds")).filter((n) => n.endsWith(".json")).length;
const found = () => api.sounds.find({ limit: 100 }) as Promise<any>;
check("its sounds are measured", (await found()).measured_now === 3 && kept() === 3, kept());
/** away by `go`, searched, brought back by `back`, searched again */
const roundTrip = async (go: () => void, back: () => void) => {
  go();
  let gone: any;
  try { gone = await found().catch((e: any) => ({ error: e.code ?? e.message })); } finally { back(); }
  return { gone, held: kept(), again: await found() };
};
const unplugged = await roundTrip(() => renameSync(away, away + ".away"), () => renameSync(away + ".away", away));
check("a folder that is not there is said to be missing, among the first problems", unplugged.gone.catalogued === 0 && unplugged.gone.problems?.some((p: any) => p.path.endsWith("sfx") && /not there/.test(p.reason)), unplugged.gone);
check("  and its measures are kept and used again when it is back", unplugged.held === 3 && unplugged.again.catalogued === 3 && unplugged.again.measured_now === 0, { held: unplugged.held, measured_now: unplugged.again.measured_now });
// a mode that this account or file system ignores leaves the folder listable: then there is nothing to lose
for (const [what, dir, left] of [["a folder that cannot be reached", disk, 0], ["a subfolder that cannot be listed", join(away, "sub"), 2]] as const) {
  let locks = false;
  const r = await roundTrip(() => { chmodSync(dir, 0); try { readdirSync(dir); } catch { locks = true; } }, () => chmodSync(dir, 0o755));
  check(`${what} is reported and its measures kept`, r.held === 3 && r.again.measured_now === 0 && r.again.catalogued === 3
    && (!locks || (r.gone.catalogued === left && r.gone.problems?.some((p: any) => /cannot list the folder/.test(p.reason)))), { locks, ...r });
}
const emptied = await roundTrip(() => { rmSync(join(away, "one.wav")); renameSync(join(away, "sub"), join(tmp, "sub-gone")); }, () => {});
check("files and subfolders removed from a folder that is there are forgotten", emptied.held === 1, emptied.held);
const listed = api.sounds.folders().folders.find((f: string) => f.endsWith("sfx"))!;
renameSync(away, away + ".away");
await api.sounds.remove(listed);
await found();
check("a folder taken off the list is forgotten, there or not", kept() === 0, kept());
await api.sounds.remove(chaff);

console.log("a scan cut short");
// ffprobe is the first program a measurement starts: this stand-in logs the file it was started for, and holds it while the gate of that name exists
const bin = join(tmp, "bin"), probes = join(tmp, "probes.log"), gates = join(tmp, "gates");
mkdirSync(gates);
fakeBin(bin, "ffprobe", `const fs = await import("node:fs"), path = await import("node:path");
const name = path.basename(process.argv.at(-1));
if (name !== "-version") fs.appendFileSync(${JSON.stringify(probes)}, name + "\\n");
const gates = [name, "all"].map((g) => path.join(${JSON.stringify(gates)}, g));
for (let i = 0; i < 6000 && gates.some((g) => fs.existsSync(g)); i++) await new Promise((r) => setTimeout(r, 10));
${passThrough(realBin("ffprobe"))}`);
process.env.PATH = bin + delimiter + process.env.PATH;
const probed = () => (existsSync(probes) ? readFileSync(probes, "utf8").split("\n").filter(Boolean) : []);
const hold = (name: string) => writeFileSync(join(gates, name), ""), letGo = (name: string) => rmSync(join(gates, name), { force: true });
const cutLib = join(tmp, "cut-lib"), cutNames = Array.from({ length: 11 }, (_, i) => `a${String(i).padStart(2, "0")}.wav`).concat("z stuck.wav");
mkdirSync(cutLib);
for (const n of cutNames) wav(join(cutLib, n), knock(0.5, 0.1));
/** a fresh catalogue of the folder, nothing measured, and an empty probe log */
const fresh = async (tag: string) => {
  process.env.AGENTCUT_CACHE = join(tmp, "cache-" + tag);
  rmSync(probes, { force: true });
};
await api.sounds.add(cutLib);
const cliFind = (...args: string[]) => {
  const child = spawn(process.execPath, [join(import.meta.dir, "..", "src", "cli.ts"), "sounds", "find", ...args], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "", code: number | null = null;
  child.stdout.on("data", (d) => (out += d));
  return { child, said: () => ({ code, out: out.slice(0, 600) }), done: new Promise<any>((done) => child.on("close", (c) => { code = c; done(out ? JSON.parse(out) : null); })) };
};

await fresh("abort");
hold("z stuck.wav");
const stop = new AbortController(), cutShort = api.sounds.find({ limit: 100, signal: stop.signal }).then(() => "finished", (e: any) => e.name);
// four files are measured at once: when the last one starts, at least eight others are done
check("the scan reaches its last file", await until(() => probed().includes("z stuck.wav"), 60_000));
stop.abort();
check("the call is aborted", (await cutShort) === "AbortError", await cutShort);
letGo("z stuck.wav");
const resumed: any = await api.sounds.find({ limit: 100 });
check("after an aborted call the finished files are not measured again", resumed.catalogued === 12 && resumed.measured_now <= 4, { catalogued: resumed.catalogued, measured_now: resumed.measured_now });

await fresh("kill");
hold("z stuck.wav");
const killed = cliFind();
check("the CLI scan reaches its last file", await until(() => probed().includes("z stuck.wav"), 60_000));
killed.child.kill("SIGKILL");
await killed.done;
letGo("z stuck.wav");
const after: any = await api.sounds.find({ limit: 100 });
check("after a killed process the finished files are not measured again, and the one it was on is measured", after.catalogued === 12 && after.measured_now >= 1 && after.measured_now <= 4, { catalogued: after.catalogued, measured_now: after.measured_now });

await fresh("two");
hold("all");
const two = [cliFind("--limit", "100"), cliFind("--limit", "100")];
check("two processes are measuring at once", await until(() => probed().length >= 8, 60_000), probed());
letGo("all");
const both2 = await Promise.all(two.map((t) => t.done));
check("two scans at once both answer with every file", both2.every((r) => r?.catalogued === 12 && r.remaining === 0), both2.map((r, i) => (r?.ok ? [r.catalogued, r.remaining] : two[i].said())));
// only what one of them was still on when the other ran out of files may be measured twice
check("  and share the measuring", probed().length <= 16, probed());
check("  and the catalogue holds them all", ((await api.sounds.find({ limit: 100 })) as any).measured_now === 0);

await fresh("parts");
const part1: any = await api.sounds.find({ query: "a10", budget_ms: 0 });
check("a search with no time left measures one round, the files its words name first, and says what remains", part1.measured_now === 4 && part1.catalogued === 4 && part1.remaining === 8 && part1.results[0]?.name === "a10.wav" && /call again/.test(part1.hint), part1);
const none4: any = await api.sounds.find({ query: "elephant", budget_ms: 0 });
check("  it never says nothing fits while files remain", none4.total === 0 && none4.remaining === 4 && !/nothing fits/.test(none4.hint) && /4 files are not measured yet/.test(none4.hint), none4);
const last: any = await api.sounds.find({ query: "elephant", budget_ms: 0 });
check("  and does once all are measured", last.measured_now === 4 && last.remaining === 0 && /nothing fits/.test(last.hint), last);

const heard: any = (await api.sounds.find({ query: "a00" })).results[0];
wav(join(cutLib, "new.wav"), knock(0.5, 0.1));
rmSync(probes, { force: true });
const got = await api.sounds.byId(heard.id);
check("hearing a catalogued sound measures nothing else first", got.path === heard.path && probed().length === 0, probed());
rmSync(join(cutLib, "new.wav"));

for (const n of cutNames.slice(0, 6)) writeFileSync(join(cutLib, n), "not a sound");
await fresh("broken");
const rounds: any[] = [];
for (let i = 0; i < 6 && rounds.at(-1)?.remaining !== 0; i++) rounds.push(await api.sounds.find({ limit: 100, budget_ms: 0 }));
check("files that cannot be measured do not keep the others from their turn", rounds.at(-1).remaining === 0 && rounds.at(-1).catalogued === 6 && rounds.at(-1).failed === 6 && rounds.length === 3, rounds.map((r) => [r.catalogued, r.remaining, r.failed]));
await api.sounds.remove(cutLib);

chmodSync(locked, 0o600);
if (!process.argv.includes("--keep")) await removeTmp(tmp);
if (failures()) { console.log(`\n${failures()} check(s) FAILED`); process.exit(1); }
console.log("\nOK - all sound folder checks passed");
