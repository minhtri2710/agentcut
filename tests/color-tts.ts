// Colour grading (color field -> FFmpeg), scopes, and TTS provider selection / HTTP request building (local server, no network).
// Run: bun tests/color-tts.ts [--keep]          (needs ffmpeg on PATH)
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ARGS, fakeBin, fakePath, passThrough, realBin, writeFake } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, probeValue, removeTmp } from "./harness.ts";

const tmp = makeTmp("colortts");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache"); // isolated cache root - set before importing the API
for (const k of ["AGENTCUT_TTS_PROVIDER", "AGENTCUT_TTS_URL", "AGENTCUT_TTS_KEY", "AGENTCUT_TTS_MODEL", "AGENTCUT_TTS_VOICE", "AGENTCUT_PIPER_MODEL"]) delete process.env[k];
const api = await import("./author-api.ts");
// this suite's rows are about colour, speech and analyses, not concurrency: a write reads the project's revision (info) and applies at it.
// The rows about a writer landing mid-batch pass theirs by hand (api.apply).
const { gradeChain, gradeIssues, LOOKS } = await import("../src/color.ts");
const T = await import("../src/tts.ts");
const AN = await import("../src/analyze.ts");
const { filterChain, probe } = await import("../src/media.ts");

const throwsCode = (f: () => unknown, code: string) => { try { f(); return false; } catch (e: any) { return e.code === code || e.message; } };
const rejectsCode = async (f: () => Promise<unknown>, code: string) => { try { await f(); return false; } catch (e: any) { return e.code === code || e.message; } };
/** mean R,G,B of a still (ffmpeg scales to 1x1). */
const meanRgb = (file: string) => [...(spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "scale=1:1:flags=area", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout as Buffer)];

const m = join(tmp, "media");
mkdirSync(m);
ff("-f", "lavfi", "-i", "color=c=0x808080:size=320x180:rate=30:duration=2", "-pix_fmt", "yuv420p", join(m, "grey.mp4"));

console.log("grade -> ffmpeg");
check("every look builds a chain", Object.keys(LOOKS).every((k) => gradeChain({ look: k }).length > 0));
check("explicit field overrides the look", gradeChain({ look: "bw", saturation: 1 }).join().includes("contrast=1.15") && !gradeChain({ look: "bw", saturation: 1 }).join().includes("saturation"));
const full = { exposure: 0.5, temperature: 0.4, tint: 0.2, lift: [0.1, 0, -0.1], gain: [0, 0, 0.1], curves: { master: [[0, 0.05], [1, 1]], r: [[0, 0], [1, 0.9]] }, contrast: 1.1, saturation: 1.2, hsl: { reds: { hue: 10, saturation: 0.2, lightness: -0.1 } }, vibrance: 0.3 };
const chain = gradeChain(full);
check("filter order: exposure, temperature, balance, curves, eq, hsl, vibrance",
  JSON.stringify(chain.map((f) => f.split("=")[0])) === JSON.stringify(["exposure", "colortemperature", "colorbalance", "curves", "eq", "huesaturation", "vibrance"]), chain);
const run = spawnSync("ffmpeg", ["-v", "error", "-i", join(m, "grey.mp4"), "-frames:v", "1", "-vf", chain.join(","), "-f", "null", "-"], { encoding: "utf8" });
check("full chain is accepted by ffmpeg", run.status === 0, run.stderr);
{
  // film-stock looks move a muted colourful frame (testsrc2 at 0.4 saturation, so a look has room to add colour) the way the stock is known for (signalstats: means 0..255)
  const stats = (look?: string) => {
    const vf = [...(look ? gradeChain({ look }) : []), "signalstats", "metadata=print:file=-"].join(",");
    const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=0.1", "-frames:v", "1", "-vf", "eq=saturation=0.4," + vf, "-f", "null", "-"], { encoding: "utf8" });
    const g = (k: string) => Number(new RegExp(`signalstats\\.${k}=([\\d.]+)`).exec(r.stdout)?.[1]);
    return { sat: g("SATAVG"), spread: g("YHIGH") - g("YLOW"), warm: g("VAVG") - g("UAVG"), ok: r.status === 0 };
  };
  const b = stats(), s: Record<string, ReturnType<typeof stats>> = {};
  for (const k of ["kodak_gold", "portra", "velvia", "cinestill", "bleach_bypass", "kodachrome"]) s[k] = stats(k);
  check("film looks: each chain is accepted by ffmpeg", Object.values(s).every((x) => x.ok && Number.isFinite(x.sat)), s);
  check("film looks move the frame as the stock is known for: gold warmer, cinestill cooler, velvia and kodachrome more saturated, portra and bleach bypass less, bleach bypass more contrast",
    s.kodak_gold.warm > b.warm + 2 && s.cinestill.warm < b.warm - 2 && s.velvia.sat > b.sat * 1.2 && s.kodachrome.sat > b.sat * 1.1
      && s.portra.sat < b.sat * 0.95 && s.bleach_bypass.sat < b.sat * 0.6 && s.bleach_bypass.spread > b.spread, { b, s });
}

const P = join(tmp, "proj");
api.create(P, { preset: "720p" });
await applyLatest(P, [{ op: "add_clip", track: "main", src: join(m, "grey.mp4"), duration: 2 }]);
const base = meanRgb((await api.frame(P, 1, { out: join(tmp, "base.png") })).image);
await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { color: { temperature: 0.8 } } }]);
const warm = meanRgb((await api.frame(P, 1, { out: join(tmp, "warm.png") })).image);
check("temperature + makes grey warmer (R up, B down)", warm[0] > base[0] + 5 && warm[2] < base[2] - 5, { base, warm });
await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { color: { exposure: 1 } } }]);
const bright = meanRgb((await api.frame(P, 1, { out: join(tmp, "bright.png") })).image);
check("exposure +1 brightens", bright[1] > base[1] + 40, { base, bright });

const bad = await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { color: { look: "warmm", exposure: 9, lift: [1, 2], curves: { master: [[0.5, 0], [0.2, 1]] }, hsl: { pinks: {} }, bogus: 1 } } }]).catch((e) => e);
const issues = bad.details?.issues ?? [];
const paths = issues.map((i: any) => i.path.replace(/^.*\.color\./, ""));
check("bad grade rejected with one issue per problem", bad.code === "validation_failed" && ["look", "exposure", "lift", "curves.master", "hsl.pinks", "bogus"].every((k) => paths.includes(k)), paths);
check("look typo suggests the right name", issues.find((i: any) => i.path.endsWith(".look"))?.hint?.includes("'warm'"));
check("audio clips have no color field", !("color" in (api.schema() as any).clip_types.audio));

console.log("filters");
{
  const Q = join(tmp, "projq");
  api.create(Q, { preset: "720p" });
  await applyLatest(Q, [{ op: "add_clip", track: "main", src: join(m, "grey.mp4"), duration: 2 }]);
  const unknown = await applyLatest(Q, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "not_a_filter" }] } }]).catch((e) => e);
  check("an unknown filter type is rejected with the filter list", unknown.code === "validation_failed" && unknown.details?.issues?.some((i: any) => i.message.includes("unknown filter") && i.hint.includes("lut")), unknown.details);
  // every character that is special in a filtergraph, plus a space and "=" , in the directory and file name (Windows forbids ":" and "\\"
  // in a name; there the drive letter's ":" is in the path)
  const win = process.platform === "win32";
  const dir = join(tmp, win ? "lut q'x,y[w]v;u= s" : "lut q'x:y,z[w]v;u\\t= s");
  mkdirSync(dir);
  const cube = join(dir, win ? "red a'b,d[e];f.cube" : "red a'b:c,d[e];f.cube");
  const all = (rgb: string) => ["LUT_3D_SIZE 2", ...Array(8).fill(rgb)].join("\n") + "\n";
  writeFileSync(cube, all("1 0 0"));
  const b0 = meanRgb((await api.frame(Q, 1, { out: join(tmp, "nolut.png") })).image);
  await applyLatest(Q, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "lut", path: cube }] } }]);
  const b1 = await api.frame(Q, 1, { out: join(tmp, "lut.png") }).then((f) => meanRgb(f.image), () => [-1, -1, -1]);
  {
    // Windows drive letter: the platform is presented as win32 only while the chain is built
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try { check("lut path on a Windows drive: separators become /, the colon and the space are escaped at both levels", filterChain([{ type: "lut", path: "C:\\a b\\x,y.cube" }])[0] === "lut3d=file=C\\\\:/a\\\\\\ b/x\\,y.cube", filterChain([{ type: "lut", path: "C:\\a b\\x,y.cube" }])); }
    finally { Object.defineProperty(process, "platform", platform); }
  }
  check("lut at a path with filtergraph-special characters is applied", Math.abs(b0[0] - b0[1]) < 8 && b1[0] > 200 && b1[1] < 40 && b1[2] < 40, { b0, b1 });
  { // a file name that ends in a space: ffmpeg must be handed that exact name, space included (an unescaped value loses its trailing space).
    // Where the file can exist, lut3d opens it, then rejects its type '.cube '; on Windows, which drops a trailing space from a name it creates,
    // it cannot open it and names the whole path, space included. A name that lost the space is a recognised .cube that opens or is missing as trail.cube:
    const sp = join(dir, "trail.cube ");
    writeFileSync(sp, all("1 0 0"));
    const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x808080:s=16x16:d=0.1", "-vf", filterChain([{ type: "lut", path: sp }])[0], "-frames:v", "1", "-f", "null", "-"], { encoding: "utf8" });
    const named = process.platform === "win32" ? r.stderr.includes(`${sp.replace(/\\/g, "/")}: No such file`) : r.stderr.includes("'.cube ' file type");
    check("lut path ending in a space names that exact file", named, r.stderr);
  }
  // filter parameter values are typed and validated before they enter a filter graph: numbers in range, colours as 0xRRGGBB
  const R = join(tmp, "projr");
  api.create(R, { preset: "720p" });
  ff("-f", "lavfi", "-i", "color=c=0x00ff00:size=320x180:rate=30:duration=2", "-pix_fmt", "yuv420p", join(m, "green.mp4"));
  ff("-f", "lavfi", "-i", "color=c=0xff0000:size=320x180:rate=30:duration=2", "-pix_fmt", "yuv420p", join(m, "red.mp4"));
  await applyLatest(R, [{ op: "add_clip", track: "main", src: join(m, "grey.mp4"), duration: 2 }]);
  const rev = (await api.info(R, "json")).revision;
  const badValues = [
    ["a non-numeric eq value", { type: "eq", brightness: "0.1,more" }, "brightness"],
    ["an eq value out of range", { type: "eq", gamma: 99 }, "gamma"],
    ["a chromakey colour with extra characters", { type: "chromakey", color: "#00ff00,more" }, "color"],
    ["a chromakey similarity out of range", { type: "chromakey", similarity: 5 }, "similarity"],
    ["a blur radius that is a string", { type: "blur", radius: "5x" }, "radius"],
    ["an unknown filter parameter", { type: "denoise", power: 3 }, "power"],
  ] as const;
  for (const [what, f, key] of badValues) {
    const e = await applyLatest(R, [{ op: "update_clip", id: "vid1", set: { filters: [f] } }]).catch((x) => x);
    check(`${what} is rejected by validate and the batch is not applied`, e.code === "validation_failed" && e.details?.issues?.some((i: any) => i.path.endsWith(`.filters[0].${key}`)) && (await api.info(R, "json")).revision === rev, e.details ?? e);
  }
  check("filterChain fails closed on a non-numeric value", throwsCode(() => filterChain([{ type: "eq", brightness: "0.1,more" }]), "bad_filter") === true);
  check("filterChain fails closed on a non-finite value", [Infinity, NaN].every((v) => throwsCode(() => filterChain([{ type: "blur", radius: v }]), "bad_filter") === true));
  check("filterChain fails closed on an out-of-range value", throwsCode(() => filterChain([{ type: "vignette", strength: 7 }]), "bad_filter") === true);
  check("filterChain fails closed on a chromakey colour with extra characters", throwsCode(() => filterChain([{ type: "chromakey", color: "#00ff00,more" }]), "bad_filter") === true);
  check("valid eq and chromakey build the same chains as before", JSON.stringify(filterChain([{ type: "eq", brightness: 0.2, contrast: 1.5 }, { type: "chromakey", color: "#00ff00", similarity: 0.2 }, "chromakey"]))
    === JSON.stringify(["eq=brightness=0.2:contrast=1.5", "format=rgba,chromakey=0x00ff00:0.2:0.05", "format=rgba,chromakey=0x00ff00:0.1:0.05"]), filterChain([{ type: "eq", brightness: 0.2, contrast: 1.5 }]));
  await applyLatest(R, [{ op: "update_clip", id: "vid1", set: { filters: [{ type: "eq", brightness: 0.2, contrast: 1.5 }] } }]);
  const eqPix = meanRgb((await api.frame(R, 1, { out: join(tmp, "eq.png") })).image);
  ff("-i", join(m, "grey.mp4"), "-vf", "eq=brightness=0.2:contrast=1.5", "-frames:v", "1", join(tmp, "eq-ref.png"));
  const eqRef = meanRgb(join(tmp, "eq-ref.png"));
  check("a valid eq renders like the same filter run directly", eqPix.every((v, i) => Math.abs(v - eqRef[i]) < 6) && eqPix[0] !== 128, { eqPix, eqRef });
  let ki = 0;
  for (const [what, src, color, keyed] of [["default green", "green.mp4", undefined, true], ["explicit hex", "green.mp4", "#00ff00", true], ["a colour that is not in the clip", "green.mp4", "#ff0000", false], ["red", "red.mp4", "#ff0000", true]] as const) {
    const K = join(tmp, `projk${ki++}`);
    api.create(K, { preset: "720p" });
    await applyLatest(K, [{ op: "add_clip", track: "main", src: join(m, src), duration: 2, filters: [color ? { type: "chromakey", color, similarity: 0.2 } : { type: "chromakey", similarity: 0.2 }] }]);
    const px = meanRgb((await api.frame(K, 1, { out: join(tmp, "key.png") })).image);
    check(`chromakey ${what}: ${keyed ? "keyed out" : "kept"}`, keyed ? Math.max(...px) < 40 : Math.max(...px) > 200, px);
  }
}

console.log("scopes");
await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { color: null } }]);
const sc = await api.scopes(P, 1, { out: join(tmp, "scopes.jpg") });
check("scopes image written", existsSync(sc.image) && readFileSync(sc.image).length > 5000);
check("mid-grey: luma ~0.5, no cast, no saturation", Math.abs(sc.stats.luma.avg - 0.5) < 0.05 && Math.abs(sc.stats.cast.u) < 0.02 && Math.abs(sc.stats.cast.v) < 0.02 && sc.stats.saturation_avg < 0.02, sc.stats);
await applyLatest(P, [{ op: "update_clip", id: "vid1", set: { color: { temperature: 0.8 } } }]);
const sw = await api.scopes(P, 1, { out: join(tmp, "scopes-warm.jpg") });
check("warm grade shows as a red/yellow cast (u < 0, v > 0)", sw.stats.cast.u < -0.02 && sw.stats.cast.v > 0.01, sw.stats);

console.log("tts provider selection");
check("default is system", T.pickProvider(undefined, {}).provider === "system");
check("plain voice name stays system", JSON.stringify(T.pickProvider("Linh", {})) === JSON.stringify({ provider: "system", voice: "Linh" }));
check("openai:nova prefix", JSON.stringify(T.pickProvider("openai:nova", {})) === JSON.stringify({ provider: "openai", voice: "nova" }));
check("bare 'piper' uses the env model", JSON.stringify(T.pickProvider("piper", {})) === JSON.stringify({ provider: "piper" }));
check("env default provider applies to unprefixed voices", T.pickProvider("onyx", { AGENTCUT_TTS_PROVIDER: "openai" }).provider === "openai");
check("unknown env provider fails closed", throwsCode(() => T.pickProvider(undefined, { AGENTCUT_TTS_PROVIDER: "polly" }), "bad_voice") === true);
check("url: base, /v1 and full path all normalise",
  T.speechUrl({ AGENTCUT_TTS_URL: "http://h:1" }) === "http://h:1/v1/audio/speech" && T.speechUrl({ AGENTCUT_TTS_URL: "http://h:1/v1/" }) === "http://h:1/v1/audio/speech"
  && T.speechUrl({ AGENTCUT_TTS_URL: "http://h:1/x/audio/speech" }) === "http://h:1/x/audio/speech");
check("key alone means api.openai.com; nothing set means unconfigured", T.speechUrl({ AGENTCUT_TTS_KEY: "k" }) === "https://api.openai.com/v1/audio/speech" && T.speechUrl({}) === null);
const b = T.speechBody("hi", undefined, 350, { AGENTCUT_TTS_MODEL: "kokoro", AGENTCUT_TTS_VOICE: "af_bella" });
check("body: env model/voice, wav, rate -> speed", b.model === "kokoro" && b.voice === "af_bella" && b.response_format === "wav" && b.speed === 2 && b.input === "hi", b);
check("piper without a model is a missing_dependency", await rejectsCode(() => AN.tts("x", join(tmp, "p.wav"), "piper"), "missing_dependency") === true);
{
  // the espeak branch is the non-darwin, non-win32 one: present it as linux; no engine is installed here, so a valid voice ends at missing_dependency
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    const bv = async (v: string) => { try { await AN.tts("x", join(tmp, "v.wav"), v); return null; } catch (e: any) { return e; } };
    const e = await bv("-x");
    check("espeak voice that reads as an option is a bad_voice with a hint", e?.code === "bad_voice" && !!e.hint, e && { code: e.code, msg: e.message });
    check("espeak voice with a path separator is a bad_voice", (await bv("en/../x"))?.code === "bad_voice");
    check("espeak voice names like en-us and en+f3 pass the voice check", (await Promise.all(["en-us", "en+f3", "vi", "mb-en1"].map(bv))).every((r) => r?.code !== "bad_voice"));
  } finally { Object.defineProperty(process, "platform", platform); }
}
{
  // an espeak-ng stand-in (first on PATH, presented as linux): it lists two voices and fails for a voice it does not list.
  // Presented as linux, the lookup wants the name without .exe; on Windows an empty file of that name answers it, and the start finds <name>.exe
  const onWindows = process.platform === "win32"; // read before the rows below present the platform as linux
  const linuxFake = (dir: string, name: string) => { fakeBin(dir, name, espeak); if (onWindows) writeFileSync(join(dir, name), ""); };
  const eDir = join(tmp, "fake-espeak");
  mkdirSync(eDir);
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-ar", "22050", join(eDir, "ok.wav"));
  const head = "Pty Language       Age/Gender VoiceName          File                 Other Languages\n";
  const espeak = `${ARGS}const d = (await import("node:path")).dirname(process.execPath);
if (args.includes("--voices")) { process.stdout.write(${JSON.stringify(head + " 5  en-us          --/M      English_(America)  gmw/en-US            (en 3)\n 5  vi             --/M      Vietnamese         aav/vi\n 5  zh-cmn         --/M      Chinese_(Mandarin) sit/cmn              (zh-cmn 5)(zh 5)\n")}); process.exit(0); }
if (args.includes("--voices=mb")) { process.stdout.write(${JSON.stringify(head + " 5  en             M         english-mb-en1     mb/mb-en1            (en 2)\n")}); process.exit(0); }
if (fs.existsSync(d + "/broken")) { process.stderr.write("synthesis broke\\n"); process.exit(1); }
const voice = after("-v") ?? "";
if (["", "en-us", "en-us+f3", "vi"].includes(voice)) fs.copyFileSync(d + "/ok.wav", after("-w"));
else { process.stderr.write("Failed to read voice " + voice + "\\n"); process.exit(1); }`;
  linuxFake(eDir, "espeak-ng");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!, pathWas = process.env.PATH;
  Object.defineProperty(process, "platform", { value: "linux" });
  process.env.PATH = `${eDir}${delimiter}${pathWas}`;
  try {
    const speak = async (v: string) => { try { await AN.tts("x", join(tmp, "e.wav"), v); return null; } catch (e: any) { return e; } };
    const bad = await speak("zz-nope");
    check("espeak: a voice that is not installed is a bad_voice that names the voices listing", bad?.code === "bad_voice" && /list_voices/.test(bad.hint ?? "") && /agentcut voices/.test(bad.hint ?? "") && /espeak-ng --voices/.test(bad.hint ?? ""), bad && { code: bad.code, msg: bad.message, hint: bad.hint });
    check("espeak: the bad_voice message keeps what espeak printed", /Failed to read voice zz-nope/.test(bad?.message ?? ""), bad && bad.message);
    const second = await speak("zh"), mb = await speak("mb-en1");
    check("espeak: a failing synthesis with a voice from a later language group is a tts_failed, not a bad_voice", second?.code === "tts_failed", second && { code: second.code, msg: second.message });
    check("espeak: a failing synthesis with a voice only the mbrola listing shows is a tts_failed, not a bad_voice", mb?.code === "tts_failed", mb && { code: mb.code, msg: mb.message });
    check("espeak: an installed voice, with or without a variant, synthesizes", (await speak("vi")) === null && (await speak("en-us+f3")) === null);
    const plain = join(tmp, "fake-espeak-plain");
    linuxFake(plain, "espeak");
    copyFileSync(join(eDir, "ok.wav"), join(plain, "ok.wav"));
    process.env.PATH = [plain, ...pathWas!.split(delimiter).filter((d) => !existsSync(join(d, "espeak-ng")))].join(delimiter); // a real espeak-ng would be preferred over the stand-in espeak
    const badPlain = await speak("zz-nope");
    check("espeak: the hint names the binary that ran (espeak, not espeak-ng)", badPlain?.code === "bad_voice" && /espeak --voices/.test(badPlain.hint ?? "") && !/espeak-ng/.test(badPlain.hint ?? ""), badPlain && { code: badPlain.code, hint: badPlain.hint });
    process.env.PATH = `${eDir}${delimiter}${pathWas}`;
    writeFileSync(join(eDir, "broken"), "");
    const broke = await speak("vi");
    check("espeak: a failure with an installed voice stays tts_failed", broke?.code === "tts_failed", broke && { code: broke.code, msg: broke.message });
  } finally { Object.defineProperty(process, "platform", platform); process.env.PATH = pathWas; }
}
{
  // the SAPI branch: the platform is presented as win32 and a fake `powershell` (in the test tmp, first on PATH) stands in for the real one.
  // The voice and the output path must reach it as the two named variables, never as script text.
  const fakeDir = join(tmp, "fake-ps");
  mkdirSync(fakeDir);
  ff("-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-ar", "22050", join(fakeDir, "ok.wav"));
  const at = (f: string) => JSON.stringify(join(fakeDir, f));
  const logic = `${ARGS}fs.readFileSync(0);
fs.writeFileSync(${at("argv")}, args.map((a) => a + "\\0").join(""));
fs.writeFileSync(${at("voice")}, process.env.AGENTCUT_SAPI_VOICE ?? "");
fs.writeFileSync(${at("out")}, process.env.AGENTCUT_SAPI_OUT ?? "");
if (fs.existsSync(${at("unknown")})) { process.stdout.write("Alpha Voice\\nBeta Voice\\n"); process.exit(3); }
if (process.env.AGENTCUT_SAPI_OUT) fs.copyFileSync(${at("ok.wav")}, process.env.AGENTCUT_SAPI_OUT);`;
  if (process.platform !== "win32") fakeBin(fakeDir, "powershell", logic); // a name without .exe, which win32 does not start
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const pathWas = process.env.PATH;
  const sapi = async (voice?: string, rate?: number) => {
    const out = join(tmp, "sapi.wav");
    rmSync(out, { force: true });
    for (const f of ["argv", "voice", "out"]) rmSync(join(fakeDir, f), { force: true });
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.PATH = `${fakeDir}${delimiter}${pathWas}`;
    try { await AN.tts("hello", out, voice, rate); return { out, err: null as any }; }
    catch (err: any) { return { out, err }; }
    finally { Object.defineProperty(process, "platform", platform); process.env.PATH = pathWas; }
  };
  const seen = (f: string) => readFileSync(join(fakeDir, f), "utf8");
  const script = () => seen("argv").split("\0")[2] ?? "";
  try {
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.PATH = fakeDir;
      let listed = await AN.ttsVoices();
      check("sapi: without powershell, the system provider and voices are unavailable",
        listed.providers.find((p) => p.name === "system")?.available === false && !listed.voices.some((v) => v.provider === "system"));
      writeFake(join(fakeDir, "powershell.exe"), logic);
      listed = await AN.ttsVoices();
      check("sapi: with powershell, the system provider and default voice are available",
        listed.providers.find((p) => p.name === "system")?.available === true && listed.voices.some((v) => v.provider === "system" && v.name === "default"));
    } finally { Object.defineProperty(process, "platform", platform); process.env.PATH = pathWas; }
    const plain = await sapi();
    check("sapi: a normal run produces the output file", plain.err === null && existsSync(plain.out), plain.err && plain.err.message);
    check("sapi: the output path reaches powershell as the variable, not in the script text",
      seen("out").endsWith("tts.wav") && seen("out").includes("agentcut-tts-") && !script().includes("agentcut-tts-") && !script().includes(seen("out")), { out: seen("out"), script: script() });
    check("sapi: no voice leaves the voice variable empty", seen("voice") === "");
    await sapi(undefined, 225);
    check("sapi: rate stays an integer in the script", /\$s\.Rate=2;/.test(script()), script());
    const chars: [string, string][] = [["apostrophe", "'"], ["U+2018", "‘"], ["U+2019", "’"], ["U+201A", "‚"], ["U+201B", "‛"], ["dollar", "$"], ["backtick", "`"], ["semicolon", ";"], ["newline", "\n"]];
    const names: [string, string][] = [...chars.map(([n, c]): [string, string] => [n, `Zq${c}Marker${c}Zq`]), ["300 chars", `Marker${"x".repeat(294)}`]];
    for (const [label, voice] of names) {
      const r = await sapi(voice);
      check(`sapi: a voice name with ${label} stays out of the script text and arrives byte for byte`,
        r.err === null && !script().includes("Marker") && seen("voice") === voice && Buffer.from(seen("voice")).equals(Buffer.from(voice)), r.err ? r.err.message : { script: script(), voice: seen("voice") });
    }
    check("sapi: a voice name with a NUL is a bad_voice", (await sapi("Zq\0Zq")).err?.code === "bad_voice");
    writeFileSync(join(fakeDir, "unknown"), "");
    const bad = await sapi("Alpha Voic");
    check("sapi: the unknown-voice exit is a bad_voice that names the installed voices", bad.err?.code === "bad_voice" && /Alpha Voice/.test(bad.err.hint) && /Beta Voice/.test(bad.err.hint) && /installed voices:/.test(bad.err.hint), bad.err && { code: bad.err.code, msg: bad.err.message, hint: bad.err.hint });
    check("sapi: the unknown-voice error carries the voice and a suggestion", /Alpha Voic/.test(bad.err?.message ?? "") && /did you mean 'Alpha Voice'/.test(bad.err?.hint ?? ""), bad.err && { msg: bad.err.message, hint: bad.err.hint });
  } finally { Object.defineProperty(process, "platform", platform); process.env.PATH = pathWas; }
}
check("openai without config is a missing_dependency", await rejectsCode(() => AN.tts("x", join(tmp, "o.wav"), "openai:nova"), "missing_dependency") === true);
check("openai key with newline is rejected as tts_failed", await rejectsCode(() => T.httpSpeech("x", tmp, "nova", undefined, { AGENTCUT_TTS_URL: "http://127.0.0.1:9/v1", AGENTCUT_TTS_KEY: "bad\nkey" }), "tts_failed") === true);

console.log("tts over http (local server)");
// the fake /v1/audio/speech server runs in its own process.
ff("-f", "lavfi", "-i", "sine=frequency=500:duration=0.7", "-ar", "24000", join(tmp, "reply.wav"));
const convertedWav = join(tmp, "duration-48k-stereo.wav");
ff("-f", "lavfi", "-i", "sine=frequency=500:duration=0.713", "-ar", "48000", "-ac", "2", convertedWav);
const wavFd = openSync(convertedWav, "r");
let headerDuration: number;
try {
  const { bytes, channels, bits, rate } = AN.wavData(wavFd, convertedWav);
  headerDuration = +((Math.floor(bytes / ((channels * bits) / 8)) / rate).toFixed(6));
} finally { closeSync(wavFd); }
const probedDuration = (await probe(convertedWav)).duration;
check("48 kHz stereo WAV header duration matches ffprobe", headerDuration === probedDuration, { headerDuration, probe: probedDuration });
const KEY = "sk-test-SECRET-123";
const serverJs = join(tmp, "server.mjs");
writeFileSync(serverJs, `import http from "node:http"; import fs from "node:fs";
const [log, wav] = process.argv.slice(2);
let active = 0, peak = 0;
http.createServer((req, res) => { let b = ""; req.on("data", (d) => b += d); req.on("end", () => {
  active++; peak = Math.max(peak, active);
  fs.appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, type: req.headers["content-type"], body: JSON.parse(b || "null"), peak }) + "\\n");
  setTimeout(() => {
    if (req.headers.authorization !== "Bearer ${KEY}") { res.writeHead(401); res.end('{"error":"bad key"}'); }
    else { res.writeHead(200, { "content-type": "audio/wav" }); res.end(fs.readFileSync(wav)); }
    active--;
  }, 500);
}); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`);
const reqLog = join(tmp, "req.log");
const srv = spawn(process.execPath, [serverJs, reqLog, join(tmp, "reply.wav")], { stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise<number>((res) => srv.stdout!.once("data", (d) => res(Number(String(d).trim()))));
try {
  Object.assign(process.env, { AGENTCUT_TTS_URL: `http://127.0.0.1:${port}/v1`, AGENTCUT_TTS_KEY: KEY, AGENTCUT_TTS_MODEL: "tts-test" });
  const out = join(tmp, "vo.wav");
  const r = await AN.tts("Xin chào", out, "openai:shimmer", 175);
  const req = JSON.parse(readFileSync(reqLog, "utf8").trim().split("\n").pop()!);
  check("POST /v1/audio/speech with bearer key + json", req.method === "POST" && req.url === "/v1/audio/speech" && req.auth === `Bearer ${KEY}` && req.type === "application/json", req);
  check("request body", JSON.stringify(req.body) === JSON.stringify({ model: "tts-test", input: "Xin chào", voice: "shimmer", response_format: "wav", speed: 1 }), req.body);
  check("reply converted to 48 kHz stereo", r.provider === "openai" && Math.abs(r.duration - 0.7) < 0.05 && /48000/.test(probeValue(out, "stream=sample_rate,channels")), r);
  const lv = await api.voices();
  check("voices lists openai as available with key status only", lv.providers.find((p: any) => p.name === "openai")?.available === true && lv.voices.some((v: any) => v.name === "openai:nova") && !JSON.stringify(lv).includes(KEY));
  await applyLatest(P, [{ op: "add_voiceover", text: "hello", voice: "openai:alloy" }]);
  check("add_voiceover goes through the http provider", (await api.info(P, "json")).timeline.tracks.find((t: any) => t.id === "voice").clips.length === 1);
  { // bad input is refused before any engine request, and the batch saves nothing
    const sent = () => readFileSync(reqLog, "utf8").length, was = sent(), timeline = JSON.stringify((await api.info(P, "json")).timeline);
    const code = async (extra: any) => (await applyLatest(P, [{ op: "add_voiceover", voice: "openai:alloy", text: "hello", ...extra }]).catch((x) => x)).code;
    check("add_voiceover: empty text is missing_input, a rate that is not positive is bad_value, no engine request, nothing saved",
      await code({ text: "  " }) === "missing_input" && await code({ rate: 0 }) === "bad_value" && await code({ rate: -3 }) === "bad_value" && await code({ rate: "175" }) === "bad_value" && sent() === was && JSON.stringify((await api.info(P, "json")).timeline) === timeline);
    await AN.tts("hello", join(tmp, "vo-null-rate.wav"), "openai:alloy", null);
    const last = JSON.parse(readFileSync(reqLog, "utf8").trim().split("\n").pop()!);
    check("tts: a null rate is the voice's default rate", sent() > was && !("speed" in last.body), last.body);
  }
  { // media/ as a link: add_voiceover is refused and the target is unchanged (content, entries, mtimes)
    const W = join(tmp, "vo-link"), t = join(tmp, "vo-link-target");
    api.create(W, { preset: "720p" });
    mkdirSync(t);
    writeFileSync(join(t, "keep.txt"), "keep");
    utimesSync(t, 1e9, 1e9);
    const snap = () => `${readdirSync(t).sort().join(",")}|${readFileSync(join(t, "keep.txt"), "utf8")}|${statSync(t).mtimeMs}`;
    const was = snap();
    rmSync(join(W, "media"), { recursive: true });
    symlinkSync(t, join(W, "media"));
    const e: any = await applyLatest(W, [{ op: "add_voiceover", text: "hello", voice: "openai:alloy" }]).catch((x) => x);
    check("media/ as a link: add_voiceover -> unsafe_path, the target is unchanged", e.code === "unsafe_path" && snap() === was, { code: e.code, now: snap() });
  }

  { // one request per sentence (arrival order varies); results stay ordered, and one-sentence scripts make one request
    const reqs = () => readFileSync(reqLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const n0 = reqs().length;
    const rs = await AN.tts("Một. Hai? Ba!", join(tmp, "vo3.wav"), "openai:shimmer");
    const got = reqs().slice(n0);
    check("http: three sentences make three requests", JSON.stringify(got.map((q: any) => q.body.input).sort()) === JSON.stringify(["Một.", "Hai?", "Ba!"].sort()), got.map((q: any) => q.body.input));
    check("http: sentence results stay in input order", JSON.stringify((rs as any).sentences.map((s: any) => s.text)) === JSON.stringify(["Một.", "Hai?", "Ba!"]), (rs as any).sentences);
    check("http: sentence requests overlap", Math.max(...got.map((q: any) => q.peak)) > 1, got.map((q: any) => q.peak));
    const ss = (rs as any).sentences ?? [];
    check("http: sentences are contiguous, start at 0 and end at the file duration",
      ss.length === 3 && ss[0].start === 0 && ss.every((s: any, i: number) => i === 0 || s.start === ss[i - 1].end) && Math.abs(ss[2].end - rs.duration) < 1 / 30 && ss.every((s: any) => Math.abs(s.end - s.start - 0.7) < 0.05), { ss, d: rs.duration });
    const n1 = reqs().length;
    const one = await AN.tts("Chỉ một câu", join(tmp, "vo1.wav"), "openai:shimmer");
    check("http: a one-sentence script makes one request and one sentence spanning the file", reqs().length === n1 + 1 && (one as any).sentences?.length === 1 && (one as any).sentences[0].text === "Chỉ một câu" && (one as any).sentences[0].start === 0 && Math.abs((one as any).sentences[0].end - one.duration) < 1 / 30, (one as any).sentences);
  }

  process.env.AGENTCUT_TTS_KEY = "sk-wrong-SECRET-456";
  let msg = "";
  try { await AN.tts("x", join(tmp, "e.wav"), "openai:nova"); } catch (e: any) { msg = `${e.code} ${e.message} ${e.hint}`; }
  check("http error surfaces status, never the key", msg.startsWith("tts_failed") && msg.includes("401") && !msg.includes("SECRET"), msg);

  // piper: fake binary on PATH records argv/stdin and writes a wav
  const bin = join(tmp, "bin"), at = (f: string) => JSON.stringify(join(tmp, f));
  fakeBin(bin, "piper", `${ARGS}fs.appendFileSync(${at("piper.calls")}, (args[0] ?? "") + "\\n");
fs.writeFileSync(${at("piper.args")}, args.join(" ") + "\\n");
fs.writeFileSync(${at("piper.stdin")}, fs.readFileSync(0));
if (after("--output_file")) fs.copyFileSync(${at("reply.wav")}, after("--output_file"));`);
  writeFileSync(join(tmp, "vi.onnx"), ""); writeFileSync(join(tmp, "vi.onnx.json"), JSON.stringify({ language: { code: "vi_VN" } }));
  Object.assign(process.env, { PATH: `${bin}${delimiter}${process.env.PATH}`, AGENTCUT_PIPER_MODEL: join(tmp, "vi.onnx"), AGENTCUT_TTS_PROVIDER: "piper" });
  const pr = await AN.tts("Chào bạn", join(tmp, "piper.wav"), undefined, 350);
  const args = readFileSync(join(tmp, "piper.args"), "utf8");
  check("piper via env default: model, length_scale, text on stdin", pr.provider === "piper" && args.includes(`--model ${join(tmp, "vi.onnx")}`) && args.includes("--length_scale 0.500") && readFileSync(join(tmp, "piper.stdin"), "utf8") === "Chào bạn", args);
  const piperCalls = () => readFileSync(join(tmp, "piper.calls"), "utf8").trim().split("\n");
  check("piper is found on PATH without being started: the one tts call is the only invocation", JSON.stringify(piperCalls()) === JSON.stringify(["--model"]), piperCalls());
  check("voices lists piper with its model language", (await api.voices("vi")).voices.some((v: any) => v.provider === "piper" && v.lang === "vi_VN"));
  check("provider detection (voices) starts no piper", JSON.stringify(piperCalls()) === JSON.stringify(["--model"]) && (await api.voices()).providers.find((p: any) => p.name === "piper")?.available === true, piperCalls());

  { // per-sentence synthesis: a fake piper that records each call and speaks 0.5 s per word without any pause (a sentence with a comma has a clause pause and a silent tail)
    const binS = join(tmp, "bin-sentences"), T = JSON.stringify(tmp + "/");
    // the call number comes from ps.n under a lock taken by an exclusive create (parts run in parallel)
    fakeBin(binS, "piper", `${ARGS}const t = ${T}, wait = (ms) => new Promise((r) => setTimeout(r, ms));
let lock;
for (;;) { try { lock = fs.openSync(t + "ps.lock", "wx"); break; } catch { await wait(10); } }
let n;
try { n = (fs.existsSync(t + "ps.n") ? Number(fs.readFileSync(t + "ps.n", "utf8")) : 0) + 1; fs.writeFileSync(t + "ps.n", n + "\\n"); }
finally { fs.closeSync(lock); fs.rmSync(t + "ps.lock"); }
const input = fs.readFileSync(0, "utf8");
fs.writeFileSync(t + "ps.in." + n, input);
fs.writeFileSync(t + "ps.ort." + n, process.env.ORT_DISABLE_TELEMETRY ?? "");
if (fs.existsSync(t + "ps.fail") && fs.readFileSync(t + "ps.fail", "utf8").trim() === String(n)) { process.stderr.write("boom\\n"); process.exit(1); }
const o = after("--output_file"), w = input.split(/\\s+/).filter(Boolean).length;
if (!w) { process.stderr.write("no words\\n"); process.exit(1); } // sine with duration 0 never ends
// a clause sentence: 1.2 s, a 0.5 s pause, 0.6 s, then a 0.5 s silent tail
const S = ["-f", "lavfi", "-t", "0.5", "-i", "anullsrc=r=22050:cl=mono"], tone = (d) => ["-f", "lavfi", "-t", d, "-i", "sine=frequency=400:sample_rate=22050"];
const a = input.includes(",") ? [...tone("1.2"), ...S, ...tone("0.6"), ...S, "-filter_complex", "[0][1][2][3]concat=n=4:v=0:a=1", o]
  : ["-f", "lavfi", "-i", "sine=frequency=400:duration=" + w * 0.5, "-ar", "22050", o];
process.exit((await import("node:child_process")).spawnSync("ffmpeg", ["-v", "error", "-y", ...a], { stdio: "inherit" }).status ?? 1);`);
    const pathWas = process.env.PATH;
    const calls = () => Number(readFileSync(join(tmp, "ps.n"), "utf8").trim());
    const input = (i: number) => readFileSync(join(tmp, `ps.in.${i}`), "utf8");
    process.env.PATH = `${binS}${delimiter}${pathWas}`;
    try {
      writeFileSync(join(tmp, "ps.n"), "0");
      const text = "Một hai ba. Bốn năm? Sáu bảy tám chín!";
      const r: any = await AN.tts(text, join(tmp, "ps.wav"));
      check("piper: three sentences make three invocations, one sentence on each stdin", calls() === 3 && JSON.stringify([input(1), input(2), input(3)].sort()) === JSON.stringify(["Một hai ba.", "Bốn năm?", "Sáu bảy tám chín!"].sort()), { calls: calls(), inputs: [input(1), input(2), input(3)] });
      const ss = r.sentences ?? [];
      check("piper: sentences are contiguous, follow each part's length and sum to the file duration (1 frame)",
        ss.length === 3 && ss[0].start === 0 && ss.every((s: any, i: number) => i === 0 || s.start === ss[i - 1].end) && Math.abs(ss[2].end - r.duration) < 1 / 30
        && [1.5, 1, 2].every((d, i) => Math.abs(ss[i].end - ss[i].start - d) < 0.05) && ss.map((s: any) => s.text).join(" ") === text, { ss, d: r.duration });
      check("piper: the joined file is 48 kHz stereo", /48000,2/.test(probeValue(join(tmp, "ps.wav"), "stream=sample_rate,channels")));

      const V = join(tmp, "vo-piper");
      api.create(V, { preset: "720p" });
      writeFileSync(join(tmp, "ps.n"), "0");
      await applyLatest(V, [{ op: "add_voiceover", text, voice: "piper", captions: "clean" }]);
      const cap = (await api.info(V, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "captions");
      const first = (k: number) => cap.words.filter((_: any, i: number) => i === 0 || /[.!?]$/.test(cap.words[i - 1].text))[k];
      check("add_voiceover: each sentence's first caption word starts at that sentence's start", [0, 1.5, 2.5].every((t, k) => first(k) && Math.abs(first(k).start - t) < 0.02), cap.words);
      check("add_voiceover: caption words keep the script", cap.words.map((w: any) => w.text).join(" ") === text);

      writeFileSync(join(tmp, "ps.n"), "0");
      const o1: any = await AN.tts("Chỉ một câu", join(tmp, "ps1.wav"));
      check("piper: a one-sentence script is one invocation and one sentence", calls() === 1 && o1.sentences?.length === 1 && o1.sentences[0].start === 0 && Math.abs(o1.sentences[0].end - o1.duration) < 1 / 30, { calls: calls(), s: o1.sentences });

      { // clause pause and silent tail inside one sentence: captions follow the detected speech, not a spread over the whole span
        const T2 = "Một hai ba. Bốn năm, sáu bảy. Chín mười.";
        const C = join(tmp, "vo-clause");
        api.create(C, { preset: "720p" });
        await applyLatest(C, [{ op: "add_voiceover", text: T2, voice: "piper", captions: "clean" }]);
        const cw = (await api.info(C, "json")).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "captions").words;
        const w = (txt: string) => cw.find((x: any) => x.text === txt);
        check("clause pause: the second clause starts at its detected speech (3.2 s), not at a spread time", w("sáu") && Math.abs(w("sáu").start - 3.2) < 0.05 && Math.abs(w("Bốn").start - 1.5) < 0.05, cw);
        check("silent tail: the sentence's last word ends before its tail (3.8 s, span ends 4.3 s)", w("bảy.") && Math.abs(w("bảy.").end - 3.8) < 0.05 && Math.abs(w("Chín").start - 4.3) < 0.05, cw);
      }
      { // the join step fails (an ffmpeg wrapper refuses the concat demuxer): tts_failed "join", no output
        const binJ = join(tmp, "bin-join");
        fakeBin(binJ, "ffmpeg", `if (process.argv.slice(2).includes("concat")) { process.stderr.write("refused\\n"); process.exit(1); }
${passThrough(realBin("ffmpeg"))}`);
        const joined = join(tmp, "ps-join.wav");
        process.env.PATH = `${binJ}${delimiter}${process.env.PATH}`;
        let err: any;
        try { await AN.tts("Một hai. Ba bốn.", joined); } catch (e: any) { err = e; } finally { process.env.PATH = `${binS}${delimiter}${pathWas}`; }
        check("a failing join is tts_failed 'tts join failed' and leaves no output", err?.code === "tts_failed" && err.message.startsWith("tts join failed") && !existsSync(joined) && readdirSync(tmp).every((f) => !f.startsWith("ps-join")), err && { code: err.code, msg: err.message });
      }

      // a failing second part: an error, no output file, nothing left beside it, an unchanged timeline
      const F = join(tmp, "vo-fail");
      api.create(F, { preset: "720p" });
      const media = () => readdirSync(join(F, "media")).sort().join(",");
      const tlJson = async () => JSON.stringify((await api.info(F, "json")).timeline);
      const wasMedia = media(), wasTl = (await tlJson());
      writeFileSync(join(tmp, "ps.n"), "0"); writeFileSync(join(tmp, "ps.fail"), "2");
      const e: any = await applyLatest(F, [{ op: "add_voiceover", text, voice: "piper", captions: "clean" }]).catch((x) => x);
      check("a failing second part fails the op with tts_failed, writes no output and leaves the timeline unchanged", e.code === "tts_failed" && calls() === 3 && media() === wasMedia && (await tlJson()) === wasTl, { code: e.code, calls: calls(), media: media(), msg: e.message });
      writeFileSync(join(tmp, "ps.n"), "0");
      const direct = join(tmp, "ps-fail.wav");
      writeFileSync(join(tmp, "ps.fail"), "3");
      check("tts(): a failing last part throws and leaves no output file", await rejectsCode(() => AN.tts(text, direct), "tts_failed") === true && !existsSync(direct) && readdirSync(tmp).every((f) => !f.startsWith("ps-fail")));
      rmSync(join(tmp, "ps.fail"));

      // onnxruntime telemetry stays off for piper whatever the inherited value
      writeFileSync(join(tmp, "ps.n"), "0");
      process.env.ORT_DISABLE_TELEMETRY = "0";
      try { await AN.tts("Chào bạn", join(tmp, "ps-ort.wav")); } finally { delete process.env.ORT_DISABLE_TELEMETRY; }
      check("piper is spawned with ORT_DISABLE_TELEMETRY=1, whatever the inherited value", readFileSync(join(tmp, "ps.ort.1"), "utf8") === "1", readFileSync(join(tmp, "ps.ort.1"), "utf8"));
    } finally { process.env.PATH = pathWas; }
  }

  // transcribe contract (whisper.cpp): whole words (-sow), punctuation is never a word of its own - it joins the previous word
  // (a leading one joins the next) and stretches its end; `text` has no space before punctuation. Fake whisper-cli on PATH.
  const tok = (text: string, from: number, to: number) => ({ text, offsets: { from, to } });
  writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok("“", 100, 200), tok(" Xin", 200, 500), tok(" chào", 500, 900), tok(" các", 900, 1100), tok(" bạn", 1100, 1400), tok(",", 1400, 1450),
    tok(" hôm", 1800, 2100), tok(" nay", 2100, 2400), tok("...", 2400, 2500), tok(" nhé", 3000, 3300), tok("!", 3300, 3350)] }));
  fakeBin(bin, "whisper-cli", `${ARGS}fs.appendFileSync(${at("whisper.calls")}, (args[0] ?? "") + "\\n");
fs.writeFileSync(${at("whisper.args")}, args.map((a) => a + "\\n").join(""));
if (after("-of")) fs.copyFileSync(${at("whisper.json")}, after("-of") + ".json");
if (after("-f")) fs.copyFileSync(after("-f"), ${at("whisper.wav")});`);
  writeFileSync(join(tmp, "fake.bin"), ""); // the model file: the engine is a stand-in, but the path is checked
  ff("-f", "lavfi", "-i", "sine=frequency=500:duration=4", join(tmp, "said.wav")); // long enough for the stand-in's words (to 3.35 s): word times stay within the media
  const tr = await AN.transcribe(join(tmp, "said.wav"), "vi", join(tmp, "fake.bin"));
  const wargs = readFileSync(join(tmp, "whisper.args"), "utf8").split("\n");
  check("transcribe asks whisper.cpp for whole words: -sow with -ml 1, the model and the language", wargs.includes("-sow") && wargs.includes("-ml") && wargs[wargs.indexOf("-m") + 1] === join(tmp, "fake.bin") && wargs[wargs.indexOf("-l") + 1] === "vi", wargs);
  check("transcribe: punctuation-only tokens join the previous word (a leading one the next)", JSON.stringify(tr.words.map((w: any) => w.text)) === JSON.stringify(["“Xin", "chào", "các", "bạn,", "hôm", "nay...", "nhé!"]), tr.words);
  check("transcribe: a word with punctuation ends where the punctuation ends, starts are untouched", JSON.stringify(tr.words.map((w: any) => [w.start, w.end])) === JSON.stringify([[0.2, 0.5], [0.5, 0.9], [0.9, 1.1], [1.1, 1.45], [1.8, 2.1], [2.1, 2.5], [3, 3.35]]), tr.words);
  check("transcribe: text has no space before punctuation", tr.text === "“Xin chào các bạn, hôm nay... nhé!" && tr.language === "vi", tr.text);
  check("transcribe starts whisper-cli once, for the transcription itself (no probe call)", readFileSync(join(tmp, "whisper.calls"), "utf8") === "-m\n", readFileSync(join(tmp, "whisper.calls"), "utf8"));
  // whisper's sound notes are not words: a bracketed span goes whole with the punctuation on it, music notes go, the other words keep their times
  {
    const json = readFileSync(join(tmp, "whisper.json"), "utf8"), wt = (ws: any[]) => JSON.stringify(ws.map((w) => [w.text, w.start, w.end]));
    const hear = (ts: any[]) => { writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "en" }, transcription: ts })); return AN.transcribe(join(tmp, "said.wav"), "en", join(tmp, "fake.bin")); };
    const notes = await hear([tok(" Hi", 100, 300), tok(" [BLANK_AUDIO]", 300, 900), tok(" Hello", 1000, 1300), tok(",", 1300, 1350), tok(" [", 1400, 1450), tok(" Music", 1450, 1700), tok(" ]", 1700, 1750),
      tok(" (upbeat", 1800, 2000), tok(" music)", 2000, 2200), tok(".", 2200, 2250), tok(" ♪", 2300, 2400), tok(" ♪♪", 2400, 2500), tok(" world", 2600, 2900), tok(".", 2900, 2950)]);
    check("transcribe: [ Music ], [BLANK_AUDIO], (upbeat music). and lone music notes are not words, in words or in text; the spoken words keep their times", wt(notes.words) === JSON.stringify([["Hi", 0.1, 0.3], ["Hello,", 1, 1.35], ["world.", 2.6, 2.95]]) && notes.text === "Hi Hello, world.", { w: wt(notes.words), t: notes.text });
    const quoted = await hear([tok(" said", 100, 400), tok(" “", 500, 550), tok("hi", 550, 800), tok("”", 800, 850)]);
    check("transcribe: an opening quote after a word joins the next word, not the previous one", wt(quoted.words) === JSON.stringify([["said", 0.1, 0.4], ["“hi”", 0.55, 0.85]]), wt(quoted.words));
    const kept = await hear([tok(" C♯", 100, 400), tok(" ♪la", 400, 700), tok(" (so", 700, 900), tok(" we", 900, 1100), tok(" go", 1100, 1300)]);
    const stray = await hear([tok(" (so", 100, 300), tok(" we", 300, 500), tok(" go", 500, 700), tok(" (laughs)", 800, 1500), tok(" ok", 1600, 1900)]);
    const forms = await hear([tok(" （笑）", 100, 400), tok(" 【音楽】", 400, 700), tok(" >>", 700, 800), tok(" [Music", 800, 1000), tok(" (upbeat)]", 1000, 1300), tok(" <<<", 1300, 1400), tok(" >>,", 1400, 1500), tok(" ok", 1500, 1800)]);
    const gluedOne = await hear([tok(" （笑）そうですね（笑）", 100, 900), tok(" ok", 1000, 1300)]);
    const gluedTwo = await hear([tok(" （笑）今日は", 100, 600), tok(" 明日も（笑）", 600, 1100), tok(" ok", 1200, 1500)]);
    const aside = await hear([tok(" (so", 100, 300), tok(" we", 300, 500), tok(" [Music]", 500, 900), tok(" go", 1000, 1200), tok(" home)", 1200, 1500), tok(" ok", 1600, 1900)]);
    const notesGlued = await hear([tok(" [Music][Applause]", 100, 500), tok(" （笑）（拍手）", 500, 900), tok(" (laughs)Hello", 900, 1300), tok(" ok", 1400, 1700)]);
    const closerFirst = await hear([tok(" )(laughs", 100, 400), tok(" music)", 400, 700), tok(" ok", 800, 1100)]);
    const starred = await hear([tok(" *crying*", 100, 400), tok(" *dog", 500, 700), tok(" barks*", 700, 900), tok(" ok", 1000, 1300), tok(" 5*3", 1300, 1600)]);
    writeFileSync(join(tmp, "whisper.json"), json);
    check("transcribe: notes glued to each other are not words, a note glued to speech stays with it", wt(notesGlued.words) === JSON.stringify([["(laughs)Hello", 0.9, 1.3], ["ok", 1.4, 1.7]]), wt(notesGlued.words));
    check("transcribe: an asterisk note (*crying*, *dog barks*) is a sound, not words; a * inside a word stays", wt(starred.words) === JSON.stringify([["ok", 1, 1.3], ["5*3", 1.3, 1.6]]), wt(starred.words));
    check("transcribe: a closer before the opener in a word is not the opener's closer", wt(closerFirst.words) === JSON.stringify([["ok", 0.8, 1.1]]), wt(closerFirst.words));
    check("transcribe: full-width notes, caption speaker marks (>>, <<<, >>,) and a note with another kind nested in it are not words", wt(forms.words) === JSON.stringify([["ok", 1.5, 1.8]]) && forms.text === "ok", { w: wt(forms.words), t: forms.text });
    check("transcribe: a word with speech after its note's closer is kept whole, notes and all (one word ending in a note too)", wt(gluedOne.words) === JSON.stringify([["（笑）そうですね（笑）", 0.1, 0.9], ["ok", 1, 1.3]]), wt(gluedOne.words));
    check("transcribe: a word with speech after its note opens no span, so a later word ending in a note does not take it", wt(gluedTwo.words) === JSON.stringify([["（笑）今日は", 0.1, 0.6], ["明日も（笑）", 0.6, 1.1], ["ok", 1.2, 1.5]]), wt(gluedTwo.words));
    check("transcribe: an opener that never closes keeps its words when a note of the other kind follows and a later word closes it", wt(aside.words) === JSON.stringify([["(so", 0.1, 0.3], ["we", 0.3, 0.5], ["go", 1, 1.2], ["home)", 1.2, 1.5], ["ok", 1.6, 1.9]]), wt(aside.words));
    check("transcribe: an opener that never closes keeps its words when a later note closes; only the note goes", wt(stray.words) === JSON.stringify([["(so", 0.1, 0.3], ["we", 0.3, 0.5], ["go", 0.5, 0.7], ["ok", 1.6, 1.9]]), wt(stray.words));
    check("transcribe keeps a word with a sharp, a word with a music note glued on (without the note) and the words after an opener that never closes", wt(kept.words) === JSON.stringify([["C♯", 0.1, 0.4], ["la", 0.4, 0.7], ["(so", 0.7, 0.9], ["we", 0.9, 1.1], ["go", 1.1, 1.3]]) && kept.text === "C♯ la (so we go", { w: wt(kept.words), t: kept.text });
  }

  // a sound that starts after its file does: the engine hears the lead as silence, so the word times are the file's
  {
    const json = readFileSync(join(tmp, "whisper.json"), "utf8"), late = join(tmp, "late-said.mov");
    ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:d=6", "-itsoffset", "2", "-f", "lavfi", "-i", "sine=frequency=500:duration=4", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", late);
    writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "en" }, transcription: [tok(" word", 200, 500)] }));
    const heard = await AN.transcribe(late, "en", join(tmp, "fake.bin")), ranged = await AN.transcribe(late, "en", join(tmp, "fake.bin"), [1, 5]);
    const stream = join(tmp, "late-said.ts");
    ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:d=6", "-itsoffset", "2", "-f", "lavfi", "-i", "sine=frequency=500:duration=4", "-pix_fmt", "yuv420p", stream);
    const carried = await AN.transcribe(stream, "en", join(tmp, "fake.bin")), part = await AN.transcribe(stream, "en", join(tmp, "fake.bin"), [1, 5]);
    writeFileSync(join(tmp, "whisper.json"), json);
    const at = (r: any) => [r.words[0]?.start, r.words[0]?.end, r.skipped_leading];
    check("  and in a transport stream", [[carried, 1.9], [part, 0.9]].every(([r, lead]: any) => Math.abs(r.words[0]?.start - 2.1) < 0.03 && Math.abs((r.skipped_leading ?? 0) - lead) < 0.03), [at(carried), at(part)]);
    check("transcribe: in a file whose sound starts 2 s in, word times are the file's, over the whole file and over a range", JSON.stringify([at(heard), at(ranged)]) === JSON.stringify([[2.1, 2.4, 1.9], [2.1, 2.4, 0.9]]), [at(heard), at(ranged)]);
  }

  // transcribe range: only [start, end] of the media goes to the engine, and the word times stay in media seconds
  {
    const src = join(tmp, "range.wav"), given = join(tmp, "whisper.wav"), fake = join(tmp, "fake.bin"), calls = () => readFileSync(join(tmp, "whisper.calls"), "utf8").split("\n").filter(Boolean).length;
    ff("-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono:d=2", "-f", "lavfi", "-i", "sine=frequency=300:duration=4:sample_rate=24000", "-filter_complex", "concat=n=2:v=0:a=1", src); // 2 s of silence, then 4 s of tone
    const dur = (f: string) => +probeValue(f, "format=duration");
    /** peak level (dB) over the first 0.5 s of a wav: about -18 for the tone, -91 or lower for digital silence */
    const startDb = (f: string) => { const m = /max_volume: (\S+) dB/.exec(spawnSync("ffmpeg", ["-v", "info", "-nostdin", "-t", "0.5", "-i", f, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr); return m ? (m[1] === "-inf" ? -Infinity : +m[1]) : NaN; };
    const engine = [[0.2, 0.5], [0.5, 0.9], [0.9, 1.1], [1.1, 1.45], [1.8, 2.1], [2.1, 2.5], [3, 3.35]], shifted = (by: number) => engine.map(([a, b]) => [+(a + by).toFixed(3), +(b + by).toFixed(3)]);
    const times = (ws: any[]) => JSON.stringify(ws.map((w) => [w.start, w.end]));
    // a leading silence is not sent: the engine gets the media from 0.1 s before the first sound, the word times are shifted by what was left out, and the result says how much
    const whole = await AN.transcribe(src, "vi", fake);
    check("no range: the engine gets the media from 0.1 s before the first sound (2 s of silence: 1.9 s left out), starting on the tone", Math.abs(dur(given) - 4.1) < 0.05 && startDb(given) > -30 && whole.skipped_leading === 1.9, { dur: dur(given), db: startDb(given), skipped: whole.skipped_leading });
    check("no range: every word start and end is the engine's time + what was left out", times(whole.words) === JSON.stringify(shifted(1.9)), times(whole.words));
    const inSilence = await AN.transcribe(src, "vi", fake, [1, 5.5]);
    check("a range that starts in silence is trimmed the same way (1 s of silence in the range: 0.9 s left out)", Math.abs(dur(given) - 3.6) < 0.05 && inSilence.skipped_leading === 0.9 && times(inSilence.words) === JSON.stringify(shifted(1.9)), { dur: dur(given), skipped: inSilence.skipped_leading, words: times(inSilence.words) });
    const ranged = await AN.transcribe(src, "vi", fake, [2, 5.5]);
    check("range [2, 5.5]: the engine gets end - start seconds, starting at start (not silent); no silence, nothing left out", Math.abs(dur(given) - 3.5) < 0.05 && startDb(given) > -30 && ranged.skipped_leading === 0, { dur: dur(given), db: startDb(given), skipped: ranged.skipped_leading });
    check("range [2, 5.5]: every word start and end is the engine's time + start", times(ranged.words) === JSON.stringify(shifted(2)), times(ranged.words));
    // the words stay inside the range: one starting at or after the end is dropped (with its punctuation), one crossing it ends at it, a zero-length one stays
    const fakeJson = readFileSync(join(tmp, "whisper.json"), "utf8");
    writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" a", 100, 300), tok(" b", 1000, 1000), tok(" c", 2800, 3300), tok(".", 3300, 3350), tok(" d", 3300, 3600), tok("!", 3600, 3650)] }));
    const held = await AN.transcribe(src, "vi", fake, [2, 5]);
    writeFileSync(join(tmp, "whisper.json"), fakeJson);
    check("range words are clamped to the range: a word past the end is dropped, one crossing it ends there, a zero-length word stays", JSON.stringify(held.words.map((w: any) => [w.text, w.start, w.end])) === JSON.stringify([["a", 2.1, 2.3], ["b", 3, 3], ["c.", 4.8, 5]]), held.words);
    check("whisper.cpp: text is the kept words, not the dropped one", held.text === "a b c.", held.text);
    // a silence inside or after the speech is left out too: the engine hears the speech pieces joined (each keeps 0.1 s of its silence, 0.25 s of silence between them) and its times map back piece by piece
    const gaps = join(tmp, "gaps.wav");
    ff("-f", "lavfi", "-i", "sine=frequency=300:duration=1:sample_rate=24000", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono:d=3", "-f", "lavfi", "-i", "sine=frequency=300:duration=1:sample_rate=24000", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono:d=2", "-filter_complex", "concat=n=4:v=0:a=1", gaps); // tone 0-1, silence, tone 4-5, silence to 7
    writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" a", 200, 500), tok(" s", 600, 1250), tok(" g", 1200, 1500), tok(" b", 1550, 1850), tok(" t", 2750, 2950)] }));
    const pieced = await AN.transcribe(gaps, "vi", fake);
    writeFileSync(join(tmp, "whisper.json"), fakeJson);
    check("silences inside and after the speech are left out: the engine gets the two tones with 0.1 s of silence on each side and 0.25 s between them (2.55 s of 7), starting on the tone", Math.abs(dur(given) - 2.55) < 0.05 && startDb(given) > -30 && pieced.skipped_leading === 0, { dur: dur(given), db: startDb(given), skipped: pieced.skipped_leading });
    const near = (x: number, y: number) => Math.abs(x - y) < 0.02;
    check("a word the engine times in the second piece lands in the second tone (engine 1.55 s -> media 4.1 s), one in the first piece keeps its time", times(pieced.words.slice(0, 1)) === "[[0.2,0.5]]" && near(pieced.words[3].start, 4.1) && near(pieced.words[3].end, 4.4), times(pieced.words));
    check("a word the engine starts in the silence between the pieces (engine 1.2 s) starts where the second piece does (3.9 s)", near(pieced.words[2].start, 3.9) && near(pieced.words[2].end, 4.05), times(pieced.words));
    check("a word starting in the first piece and ending past the join ends with the first piece (1.1 s), not in the second tone", pieced.words[1].start === 0.6 && pieced.words[1].end <= 1.1 + 1e-9 && pieced.words[1].end > 1, times(pieced.words));
    check("a word the engine times past what it heard (engine 2.75-2.95 s of 2.55) is not inverted: it starts and ends at the end of the last piece (5.1 s)", pieced.words[4].start <= pieced.words[4].end && near(pieced.words[4].start, 5.1) && near(pieced.words[4].end, 5.1), times(pieced.words));
    // the silence gate follows the noise floor: a steady hiss above -35 dB is not speech, a tone is never taken for noise
    const hiss = join(tmp, "hiss.wav"), hum = join(tmp, "hum.wav"), quiet = join(tmp, "quiet.wav");
    ff("-f", "lavfi", "-i", "anoisesrc=a=0.06:c=white:r=16000:d=4:seed=7", "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000:duration=1", "-filter_complex", "[1:a]volume=8,adelay=1500[s];[0:a][s]amix=inputs=2:duration=first:normalize=0", "-c:a", "pcm_s16le", hiss);
    ff("-f", "lavfi", "-i", "sine=frequency=50:sample_rate=16000:duration=4", "-af", "volume=0.5", "-c:a", "pcm_s16le", hum);
    ff("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=2", "-c:a", "pcm_s16le", quiet);
    const gates = [AN.speechGate(hiss), AN.speechGate(hum), AN.speechGate(quiet)];
    check("speechGate: a hiss floor (peak ~ -24 dBFS) raises the gate to 6 dB over it; a steady tone and true silence keep -35 dB", gates[0] > -20 && gates[0] < -16 && gates[1] === -35 && gates[2] === -35, gates);
    const hissed = await AN.transcribe(hiss, "vi", fake);
    check("  over that hiss the engine hears only the tone (+0.1 s each side: 1.2 s of 4), and the hiss before it is left out", Math.abs(dur(given) - 1.2) < 0.05 && Math.abs(hissed.skipped_leading - 1.4) < 0.03, { dur: dur(given), skipped: hissed.skipped_leading });
    // many pieces: the engine hears them joined whatever their count, and a word in the last one maps into the last tone
    const many = join(tmp, "many.wav");
    ff("-f", "lavfi", "-i", "aevalsrc='0.125*sin(2*PI*300*t)*lt(mod(t,1.1),0.5)':s=16000:d=440", many); // 400 x (0.5 s tone, 0.6 s silence)
    writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" y", 379050, 379250)] }));
    const lots = await AN.transcribe(many, "vi", fake);
    writeFileSync(join(tmp, "whisper.json"), fakeJson);
    check("400 speech pieces: the engine hears 0.6 + 399 x (0.7 + 0.25) = 379.65 s of 440, and a word 0.1 s into the last piece lands in the last tone (438.9-439.4 s)", Math.abs(dur(given) - 379.65) < 0.1 && lots.words[0].start >= 438.88 && lots.words[0].end <= 439.4, { dur: dur(given), w: times(lots.words) });
    writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" z", 3800, 4600)] }));
    const past = await AN.transcribe(src, "vi", fake), pastRange = await AN.transcribe(src, "vi", fake, [2, 100]);
    writeFileSync(join(tmp, "whisper.json"), fakeJson);
    check("no range, or a range ending past the media: a word the engine ends past what it heard ends at the media's end (6 s), not after it", past.words[0].start === 5.7 && past.words[0].end === 6 && pastRange.words[0].start === 5.8 && pastRange.words[0].end === 6, { none: times(past.words), range: times(pastRange.words) });

    // python whisper takes the same rules: it names its output after the wav it is given (a stand-in that does the same), and its text is rebuilt from the kept words
    {
      const binPy = join(tmp, "bin-py-range"), pathNow = process.env.PATH!, modelNow = process.env.AGENTCUT_WHISPER_MODEL;
      // named after the wav it is given (its first argument), in --output_dir
      const standIn = (json: string) => fakeBin(binPy, "whisper", `${ARGS}fs.copyFileSync(args[0], ${at("py.wav")});
fs.writeFileSync((await import("node:path")).join(after("--output_dir"), (await import("node:path")).basename(args[0], ".wav") + ".json"), ${JSON.stringify(json)});`);
      standIn('{"language":"vi","text":" a b c d","segments":[{"words":[{"word":" a","start":0.1,"end":0.3},{"word":" b","start":1,"end":1},{"word":" c","start":2.8,"end":3.3},{"word":" d","start":3.3,"end":3.6}]}]}');
      process.env.PATH = `${binPy}${delimiter}${pathNow}`; delete process.env.AGENTCUT_WHISPER_MODEL;
      try {
        const py = await AN.transcribe(src, "vi", undefined, [2, 5]);
        check("python whisper: words are clamped to the range, a word past the end is dropped from words and from text", JSON.stringify(py.words.map((w: any) => [w.text, w.start, w.end])) === JSON.stringify([["a", 2.1, 2.3], ["b", 3, 3], ["c", 4.8, 5]]) && py.text === "a b c" && py.skipped_leading === 0, { w: py.words, t: py.text });
        const lead = await AN.transcribe(src, "vi", undefined);
        check("python whisper: the engine gets the media from 0.1 s before the first sound, the times are shifted by it, and the result says so", Math.abs(dur(join(tmp, "py.wav")) - 4.1) < 0.05 && lead.skipped_leading === 1.9 && lead.words[0].start === 2 && lead.words[0].end === 2.2, { dur: dur(join(tmp, "py.wav")), skipped: lead.skipped_leading, w: lead.words[0] });
        standIn('{"language":"en","segments":[{"words":[{"word":" [BLANK_AUDIO]","start":0.1,"end":1},{"word":" (upbeat","start":1,"end":1.5},{"word":" music)","start":1.5,"end":2},{"word":" ♪","start":2,"end":2.2},{"word":" （","start":2.2,"end":2.3},{"word":"笑","start":2.3,"end":2.4},{"word":"）","start":2.4,"end":2.45},{"word":" Hi.","start":2.5,"end":2.8}]}]}');
        const pyNotes = await AN.transcribe(src, "en", undefined, [2, 5]);
        check("python whisper: its sound notes are not words either", JSON.stringify(pyNotes.words.map((w: any) => [w.text, w.start, w.end])) === JSON.stringify([["Hi.", 4.5, 4.8]]) && pyNotes.text === "Hi.", { w: pyNotes.words, t: pyNotes.text });
      } finally { process.env.PATH = pathNow; if (modelNow !== undefined) process.env.AGENTCUT_WHISPER_MODEL = modelNow; }
    }
    const before = calls();
    const bads: any[] = [[-1, 2], [2, 2], [3, 2], [NaN, 2], [0, Infinity], [0], [0, 1, 2], ["1", 2], "2-5", 3];
    const badRange = await Promise.all(bads.map((r) => rejectsCode(() => AN.transcribe(src, "vi", fake, r), "bad_value")));
    check("a bad range is bad_value and starts no engine", badRange.every((x) => x === true) && calls() === before, badRange);

    const was = process.env.AGENTCUT_WHISPER_MODEL;
    process.env.AGENTCUT_WHISPER_MODEL = fake;
    try {
      const Q = join(tmp, "cap-range");
      api.create(Q, { preset: "720p" });
      const caps = async () => (await api.info(Q, "json")).timeline.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "captions");
      await applyLatest(Q, [{ op: "add_captions", transcribe: src, language: "vi", transcribe_range: [2, 5.5] }]);
      check("add_captions transcribe_range: the captions clip holds the shifted times and no range field", (await caps()).length === 1 && times((await caps())[0].words) === JSON.stringify(shifted(2)) && !("transcribe_range" in (await caps())[0]), (await caps())[0]?.words);
      const was2 = JSON.stringify((await api.info(Q, "json")).timeline);
      const e1: any = await applyLatest(Q, [{ op: "add_captions", words: [{ text: "Hi", start: 0, end: 0.4 }], transcribe_range: [0, 2] }]).catch((x) => x);
      const e2: any = await applyLatest(Q, [{ op: "add_captions", transcribe: src, transcribe_range: [3, 3] }]).catch((x) => x);
      check("add_captions: transcribe_range without transcribe, and a bad range, are bad_value and leave the timeline unchanged", e1.code === "bad_value" && e2.code === "bad_value" && JSON.stringify((await api.info(Q, "json")).timeline) === was2, { e1: e1.code, e2: e2.code });
      writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "en" }, transcription: [tok(" [BLANK_AUDIO]", 0, 3000)] }));
      const e3: any = await applyLatest(Q, [{ op: "add_captions", transcribe: src, language: "en" }]).catch((x) => x);
      writeFileSync(join(tmp, "whisper.json"), fakeJson);
      check("add_captions over media no clip plays, whose transcription has no spoken word, is no_words naming the media and leaves the timeline unchanged", e3.code === "no_words" && e3.message?.includes(src) && JSON.stringify((await api.info(Q, "json")).timeline) === was2, { code: e3.code, msg: e3.message });
    } finally { if (was === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was; }
  }

  // add_captions transcribe: where clips on the timeline play the media, the words follow them; the captions record the cut and validate warns when it changes
  {
    const talk = join(tmp, "talk.mp4"), fake = join(tmp, "fake.bin"), was = process.env.AGENTCUT_WHISPER_MODEL, saved = readFileSync(join(tmp, "whisper.json"), "utf8");
    ff("-f", "lavfi", "-i", "color=c=blue:size=160x90:rate=30:d=8", "-f", "lavfi", "-i", "sine=f=440:d=8,volume='if(between(t,2,5),0.25,1)':eval=frame", "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", talk); // tone, 3 s of quiet tone (about -30 dBFS: heard by transcribe, silence for remove_silence at -25 dB), tone
    const said = (ws: [string, number, number][]) => writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "en" }, transcription: ws.map(([t, a, b]) => tok(" " + t, a * 1000, b * 1000)) }));
    said([["a", 0.5, 0.9], ["b", 2.2, 2.6], ["c", 3.2, 3.6], ["d", 5.5, 5.9], ["e", 6.5, 6.9], ["f", 7.8, 8]]);
    const asrCalls = () => (existsSync(join(tmp, "whisper.calls")) ? readFileSync(join(tmp, "whisper.calls"), "utf8").split("\n").filter(Boolean).length : 0);
    const tlOf = async (P: string) => (await api.info(P, "json")).timeline, capsOf = async (P: string) => (await tlOf(P)).tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "captions");
    const tw = (c: any) => c.words.map((w: any) => [w.text, w.start, w.end]);
    const stale = async (P: string) => (await api.validate(P)).issues.filter((i: any) => /timed_for/.test(i.path));
    process.env.AGENTCUT_WHISPER_MODEL = fake;
    try {
      // a clip taken from second 2, and a clip at 5 s playing source 4..8 at speed 2: a word lands at start + (word - in) / speed
      const A = join(tmp, "cap-map");
      api.create(A, { preset: "720p" });
      await applyLatest(A, [{ op: "add_clip", track: "overlay", src: talk, in: 2, duration: 3, at: 0 }, { op: "add_clip", track: "overlay", src: talk, in: 4, speed: 2, duration: 2, at: 5 }]);
      const made: any = await applyLatest(A, [{ op: "add_captions", transcribe: "talk" }]);
      const [ca] = await capsOf(A);
      check("captions of media that clips play: words land at start + (word - in) / speed, and a word no clip plays is dropped",
        (await capsOf(A)).length === 1 && JSON.stringify(tw(ca)) === JSON.stringify([["b", 0.2, 0.6], ["c", 1.2, 1.6], ["d", 5.75, 5.95], ["e", 6.25, 6.45], ["f", 6.9, 7]]), tw(ca));
      check("the captions clip does not outlive the last clip that plays the media, and the timeline does not grow",
        ca.start === 0 && ca.duration === 7 && made.duration === 7, { start: ca.start, dur: ca.duration, total: made.duration });
      check("the captions record the asset and the cut they were timed for; validate has no warning for them", JSON.stringify(ca.timed_for) === JSON.stringify({ asset: "talk", cut: [[2, 5, 0, 1], [4, 8, 5, 2]] }) && (await stale(A)).length === 0, { t: ca.timed_for, issues: await stale(A) });
      const before = asrCalls(), refused: any = await applyLatest(A, [{ op: "add_captions", transcribe: "talk", at: 1 }]).catch((e) => e);
      check("at is refused with bad_arg when the media plays on the timeline, before any engine runs", refused.code === "bad_arg" && /'at'/.test(refused.message) && asrCalls() === before && (await capsOf(A)).length === 1, { code: refused.code, msg: refused.message, calls: asrCalls() - before });
      const heard = readFileSync(join(tmp, "whisper.json"), "utf8"), tl0 = JSON.stringify(await tlOf(A));
      said([["[BLANK_AUDIO]", 0, 8]]);
      const none: any = await applyLatest(A, [{ op: "add_captions", transcribe: "talk" }]).catch((e) => e);
      writeFileSync(join(tmp, "whisper.json"), heard);
      check("add_captions over media clips play, whose transcription has no spoken word, is no_words saying so (not blaming the clips), and the timeline is unchanged", none.code === "no_words" && /'talk' has no spoken word/.test(none.message) && JSON.stringify(await tlOf(A)) === tl0, { code: none.code, msg: none.message });
      // the cut changes: a trim, then a move, each warn (in review too); putting it back clears the warning
      const trimmed: any = await applyLatest(A, [{ op: "trim_clip", id: "vid1", trim_start: 0.5 }]);
      check("trimming a clip that plays the media warns in the apply result and in validate, naming the captions clip", trimmed.issues.some((i: any) => i.level === "warning" && /timed_for/.test(i.path) && i.hint.includes(ca.id)) && (await stale(A)).length === 1, trimmed.issues);
      const rv: any = await api.review(A);
      check("review carries the same warning", JSON.stringify(rv).includes("timed_for"), Object.keys(rv));
      await applyLatest(A, [{ op: "update_clip", id: "vid1", set: { start: 0, in: 2, duration: 3 } }]);
      check("restoring the clip clears the warning", (await stale(A)).length === 0, await stale(A));
      const moved: any = await applyLatest(A, [{ op: "update_clip", id: "vid2", set: { start: 5.5 } }]);
      check("moving a clip that plays the media warns", moved.issues.some((i: any) => /timed_for/.test(i.path)) && (await stale(A)).length === 1, moved.issues);

      // remove_silence first (the video's detached audio is cut into the same segments), then one captions clip: the words follow the segments, those in the removed stretch are dropped
      const B = join(tmp, "cap-cut");
      api.create(B, { preset: "720p" });
      await applyLatest(B, [{ op: "add_clip", track: "main", src: talk }, { op: "detach_audio", id: "vid1" }, { op: "remove_silence", id: "vid1", noise_db: -25 }]);
      const tB0 = await tlOf(B), pieces = tB0.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.type === "audio"), second = pieces[pieces.length - 1];
      const cutB: any = await applyLatest(B, [{ op: "add_captions", transcribe: "talk" }]);
      const [cb] = await capsOf(B), at = (src: number) => +(second.start + (src - second.in)).toFixed(3);
      check("after remove_silence the words follow the audio pieces and those cut away are dropped: one captions clip, one engine run",
        pieces.length === 2 && cb.words.map((w: any) => w.text).join("") === "adef" && cb.words[1].start === at(5.5) && cb.words[2].start === at(6.5) && (await capsOf(B)).length === 1, { pieces: pieces.map((c: any) => [c.in, c.start, c.duration]), words: tw(cb) });
      check("the captions clip ends with the cut, so the timeline keeps its length", cb.duration <= cutB.duration + 1e-6 && Math.abs(cutB.duration - pieces.reduce((e: number, c: any) => Math.max(e, c.start + c.duration), 0)) < 1e-3 && (await stale(B)).length === 0, { cap: cb.duration, total: cutB.duration });

      // splitting a clip that plays the media leaves the same sound: no warning
      const H = join(tmp, "cap-split-played");
      api.create(H, { preset: "720p" });
      await applyLatest(H, [{ op: "add_clip", track: "overlay", src: talk, at: 0 }, { op: "add_captions", transcribe: "talk" }]);
      const splitH: any = await applyLatest(H, [{ op: "split_clip", id: "vid1", at: 3 }]);
      check("splitting a clip that plays the media gives no warning, and a clip that continues the previous one is one row", splitH.issues.length === 0 && (await stale(H)).length === 0 && JSON.stringify((await capsOf(H))[0].timed_for.cut) === JSON.stringify([[0, 8, 0, 1]]), { issues: splitH.issues, cut: (await capsOf(H))[0].timed_for.cut });

      // the cut is relative to the captions clip: the captions moved alone warn; trimming or splitting the captions clip moves its words and the cut together
      const G = join(tmp, "cap-own-start");
      api.create(G, { preset: "720p" });
      await applyLatest(G, [{ op: "add_clip", track: "overlay", src: talk, at: 0 }, { op: "add_captions", transcribe: "talk" }]);
      const wl = async () => (await stale(G)).length;
      await applyLatest(G, [{ op: "update_clip", id: "cap1", set: { start: 1 } }]);
      const alone = await wl();
      await applyLatest(G, [{ op: "update_clip", id: "cap1", set: { start: 0 } }]);
      check("the captions clip moved alone warns, and moved back it does not", alone === 1 && (await wl()) === 0, { alone, back: await wl() });
      await applyLatest(G, [{ op: "trim_clip", id: "cap1", trim_start: 0.5 }]);
      const trimmedCaps = await wl();
      await applyLatest(G, [{ op: "split_clip", id: "cap1", at: 3 }]);
      check("a head trim of the captions clip, then a split of it, leave no warning on either half (the recorded cut moves with the words)", trimmedCaps === 0 && (await capsOf(G)).length === 2 && (await wl()) === 0, { trim: trimmedCaps, halves: (await capsOf(G)).map((c: any) => c.timed_for), issues: await stale(G) });
      const magnetic: any = await applyLatest(G, [{ op: "add_track", id: "mcap", kind: "video", magnetic: true }, { op: "add_captions", transcribe: "talk", track: "mcap" }]).catch((e) => e);
      check("a transcript's captions on a magnetic track are bad_arg", magnetic.code === "bad_arg" && /magnetic/.test(magnetic.message), { code: magnetic.code, msg: magnetic.message });

      // a speed ramp is not a linear map: the clip is named and its words are not mapped
      const C = join(tmp, "cap-ramp");
      api.create(C, { preset: "720p" });
      await applyLatest(C, [{ op: "add_clip", track: "overlay", src: talk, duration: 3, at: 0 }, { op: "add_clip", track: "overlay", src: talk, in: 4, duration: 2, at: 5 }, { op: "set_keyframes", id: "vid2", prop: "speed", keyframes: [[0, 1], [1, 2]] }]);
      const ramp: any = await applyLatest(C, [{ op: "add_captions", transcribe: "talk" }]);
      check("a speed-ramped clip is named in the result and its words are not mapped", JSON.stringify(ramp.results[0].unmapped) === JSON.stringify(["vid2"]) && (await capsOf(C))[0].words.map((w: any) => w.text).join("") === "ab", { r: ramp.results[0], w: tw((await capsOf(C))[0]) });

      // media no clip plays keeps its meaning: media seconds from at, ending at the media end
      const D = join(tmp, "cap-free");
      api.create(D, { preset: "720p" });
      await applyLatest(D, [{ op: "add_captions", transcribe: talk, at: 2 }]);
      const [cd] = await capsOf(D);
      check("media that no clip plays: media seconds from at, no recorded cut, and the clip ends at the media end (8 s, not 8.3)", cd.start === 2 && cd.words[0].start === 0.5 && cd.words[5].end === 8 && cd.duration === 8 && !("timed_for" in cd), { start: cd.start, dur: cd.duration, w: tw(cd) });
      const E = join(tmp, "cap-limit");
      api.create(E, { preset: "720p" });
      await applyLatest(E, [{ op: "add_captions", transcribe: talk, transcribe_range: [0, 6] }]);
      check("a transcribe range ends the captions clip at the range end", (await capsOf(E))[0].duration === 6 && (await capsOf(E))[0].words.map((w: any) => w.text).join("") === "abcd", (await capsOf(E))[0]);
    } finally { writeFileSync(join(tmp, "whisper.json"), saved); if (was === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was; }
  }

  // analyses inside apply_ops (transcribe, speech, silence) run async with the call's signal and are kept for the call: the batch is re-run once per analysis it asks for, plus the last
  {
    const { Project } = await import("../src/project.ts"), { OPS, applyOps } = await import("../src/ops.ts");
    const src = join(tmp, "reply.wav"), load = Project.prototype.load, realNow = Date.now;
    const was = process.env.AGENTCUT_WHISPER_MODEL, started = (f: string) => (existsSync(join(tmp, f)) ? readFileSync(join(tmp, f), "utf8").trim().split("\n").length : 0);
    const ownTmp = mkdtempSync(join(tmp, "own-tmp-")), leftovers = () => readdirSync(ownTmp).filter((f) => f.startsWith("agentcut-vo-")); // its own temp dir: another run's speech folders are not this call's
    process.env.AGENTCUT_WHISPER_MODEL = join(tmp, "fake.bin");
    let rounds = 0;
    Project.prototype.load = function (this: InstanceType<typeof Project>) { rounds++; return load.call(this); }; // api.apply loads once per round
    try {
      const Z = join(tmp, "rounds"), tmpNow = process.env.TMPDIR;
      api.create(Z, { preset: "720p" });
      const w0 = started("whisper.calls"), p0 = started("piper.calls"), rev0 = (await api.info(Z)).revision, undo0 = api.history(Z).undo.length;
      rounds = 0;
      process.env.TMPDIR = ownTmp;
      let r: any;
      try { r = await api.apply(Z, [{ op: "add_captions", transcribe: src, language: "vi" }, { op: "add_voiceover", text: "Chào bạn", voice: "piper" }, { op: "add_marker", t: 1, label: "m" }], { revision: rev0 }); } // the revision is passed, not read: reading would add loads to the count
      finally { if (tmpNow === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpNow; }
      const used = rounds;
      check("two independent analysis ops and an edit take 2 rounds (one collects both analyses), start each engine once, save once and keep the speech in media/ only",
        used === 2 && started("whisper.calls") === w0 + 1 && started("piper.calls") === p0 + 1 && r.revision === rev0 + 1 && api.history(Z).undo.length === undo0 + 1
        && /^media\/vo-\d+\.wav$/.test(r.results[1].path) && readdirSync(join(Z, "media")).join() === r.results[1].path.slice(6) && leftovers().length === 0,
        { used, whisper: started("whisper.calls") - w0, piper: started("piper.calls") - p0, rev: r.revision, results: r.results.map((x: any) => x.op), media: readdirSync(join(Z, "media")), left: leftovers() });
      check("the results are those of the batch: captions from the transcript, the voiceover clip, the marker",
        r.results.map((x: any) => x.op).join() === "add_captions,add_voiceover,add_marker" && (await api.info(Z, "json")).timeline.tracks.some((t: any) => t.clips.some((c: any) => c.type === "captions" && c.words.length)) && r.results[1].duration > 0.5, r.results);

      // a caller that is not api.apply (prepare, a test) gets an internal error, never a result without the analysis
      const pz = api.openProject(Z), direct = (await (async () => { try { (await applyOps(pz, pz.load(), [{ op: "add_voiceover", text: "Chào bạn", voice: "piper" }])); return null; } catch (x: any) { return x; } })());
      check("applyOps without the api.apply runner fails closed on an analysis: an internal error, not an EditError, and no piper start", direct && !(direct instanceof Error && "code" in direct) && /^internal: /.test(direct.message) && started("piper.calls") === p0 + 1, direct && direct.message);

      // add_voiceover captions are timed for the voice clip: moving it warns, and the captions end with it
      {
        const V = join(tmp, "vo-captions");
        api.create(V, { preset: "720p" });
        const made: any = await applyLatest(V, [{ op: "add_voiceover", text: "Chào bạn", voice: "piper", captions: true }]);
        const tV = async () => (await api.info(V, "json")).timeline, vc = (await tV()).tracks.flatMap((t: any) => t.clips), voice = vc.find((c: any) => c.type === "audio"), cap = vc.find((c: any) => c.type === "captions");
        const staleV = async () => (await api.validate(V)).issues.filter((i: any) => /timed_for/.test(i.path));
        check("voiceover captions record the voice clip's cut, end with the voice clip, and have no warning", JSON.stringify(cap.timed_for) === JSON.stringify({ asset: voice.asset, cut: [[0, voice.duration, 0, 1]] }) && cap.duration <= voice.duration + 1e-6 && made.duration === voice.duration && (await staleV()).length === 0,
          { t: cap.timed_for, cap: cap.duration, voice: voice.duration, total: made.duration });
        await applyLatest(V, [{ op: "update_clip", id: voice.id, set: { start: 1 } }]);
        check("moving the voiceover clip warns that the captions no longer match", (await staleV()).length === 1, await staleV());
        await applyLatest(V, [{ op: "update_clip", id: cap.id, set: { start: 1 } }]);
        check("moving the captions clip with it clears the warning", (await staleV()).length === 0, await staleV());
      }

      // two voiceovers in one batch, in the same millisecond: each gets its own file and keeps its own speech (a stand-in piper speaks 0.5 s per word)
      {
        const binV = join(tmp, "bin-vo"), pathNow = process.env.PATH; // sentences are synthesized in parallel: each call reads its own input file
        fakeBin(binV, "piper", `${ARGS}const w = fs.readFileSync(0, "utf8").split(/\\s+/).filter(Boolean).length;
if (!w) { process.stderr.write("no words\\n"); process.exit(1); }
process.exit((await import("node:child_process")).spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=400:duration=" + w * 0.5, "-ar", "22050", after("--output_file")], { stdio: "inherit" }).status ?? 1);`);
        const V2 = join(tmp, "two-vo");
        api.create(V2, { preset: "720p" });
        process.env.PATH = `${binV}${delimiter}${pathNow}`;
        Date.now = () => 1_700_000_000_000;
        try { await applyLatest(V2, [{ op: "add_voiceover", text: "Một hai.", voice: "piper" }, { op: "add_voiceover", text: "Ba bốn năm sáu.", voice: "piper" }]); }
        finally { Date.now = realNow; process.env.PATH = pathNow; }
        const t2 = (await api.info(V2, "json")).timeline, files = readdirSync(join(V2, "media")), clips = t2.tracks.find((t: any) => t.id === "voice").clips;
        const dur = (c: any) => +probeValue(join(V2, t2.assets[c.asset].path), "format=duration");
        check("two add_voiceover ops in one millisecond write two files, each clip keeping its own speech", files.length === 2 && clips.length === 2 && clips[0].asset !== clips[1].asset
          && Math.abs(dur(clips[0]) - 1) < 0.1 && Math.abs(dur(clips[1]) - 2) < 0.1, { files, assets: clips.map((c: any) => c.asset), durs: clips.map(dur) });

        // a later op that analyses the voiceover's file: the file keeps its name from round to round, so the batch settles in 3 rounds and equals the two ops applied one after the other
        process.env.PATH = `${binV}${delimiter}${pathNow}`;
        const ac = new AbortController(), stop = setTimeout(() => ac.abort(), 20_000); // bound: an endless re-run ends here
        const V3 = join(tmp, "vo-then-silence"), V4 = join(tmp, "vo-then-silence-2"), speak = { op: "add_voiceover", text: "Một hai. Ba bốn.", voice: "piper" }, cut = { op: "remove_silence", id: "aud1" };
        api.create(V3, { preset: "720p", name: "vo" }); api.create(V4, { preset: "720p", name: "vo" });
        let b: any, a1: any, a2: any, used = -1, undo3 = 0;
        try {
          rounds = 0;
          b = await api.apply(V3, [speak, cut], { signal: ac.signal, revision: 0 }).catch((x) => x); // V3 is new: revision 0, passed because reading it would add loads to the count
          used = rounds; undo3 = api.history(V3).undo.length;
          a1 = await applyLatest(V4, [speak]); a2 = await applyLatest(V4, [cut]);
        } finally { clearTimeout(stop); process.env.PATH = pathNow; }
        const same = (o: unknown) => JSON.stringify(o).replace(/vo[-_]\d+/g, "vo-N"), tlOf = async (P: string) => { const t = (await api.info(P, "json")).timeline; delete t.revision; return t; };
        // four voiceovers with captions: each needs its speech, then the silence scan of that speech; a round collects every op's, so 3 rounds whatever the count
        process.env.PATH = `${binV}${delimiter}${pathNow}`;
        const V5 = join(tmp, "four-vo");
        api.create(V5, { preset: "720p" });
        let four: any, fourUsed = -1;
        try { rounds = 0; four = await api.apply(V5, ["Một.", "Hai ba.", "Bốn năm sáu.", "Bảy."].map((text) => ({ op: "add_voiceover", text, voice: "piper", captions: true })), { revision: 0 }).catch((x) => x); fourUsed = rounds; }
        finally { process.env.PATH = pathNow; }
        const fourClips = four?.ok ? (await api.info(V5, "json")).timeline.tracks.flatMap((t: any) => t.clips) : [];
        check("four add_voiceover ops with captions in one batch take 3 rounds and save four voices with their captions once",
          four?.ok === true && fourUsed === 3 && four.revision === 1 && fourClips.filter((c: any) => c.type === "audio").length === 4 && fourClips.filter((c: any) => c.type === "captions").length === 4,
          four?.ok ? { used: fourUsed, types: fourClips.map((c: any) => c.type) } : { code: four?.code, msg: four?.message, used: fourUsed });
        check("add_voiceover then remove_silence of its clip in one batch: 3 rounds, saved once, one voiceover file, the results and timeline of the two ops applied separately",
          b?.ok === true && used === 3 && undo3 === 1 && b.revision === 1 && readdirSync(join(V3, "media")).length === 1 && same(b.results) === same([a1.results[0], a2.results[0]]) && same((await tlOf(V3))) === same((await tlOf(V4))),
          b?.ok ? { used, undo3, media: readdirSync(join(V3, "media")) } : { code: b?.code, msg: b?.message, used });
      }

      // snap_to_beats on an audio file is an analysis too: 2 rounds and one save; the same file named twice in a batch is decoded once, and a later call reuses the decoded beats (a stand-in ffmpeg counts the beat decodes)
      {
        const binB = join(tmp, "bin-beats"), log = join(tmp, "beats.decodes"), clicks = join(tmp, "clicks.wav"), pathNow = process.env.PATH!;
        fakeBin(binB, "ffmpeg", `if (process.argv.slice(2).join(" ").includes("-f f32le")) (await import("node:fs")).appendFileSync(${JSON.stringify(log)}, "x\\n");
${passThrough(realBin("ffmpeg"))}`);
        ff("-f", "lavfi", "-i", "sine=f=1000:d=14,volume='lt(mod(t,0.5),0.05)':eval=frame", "-ar", "22050", clicks);
        const decodes = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
        const B = join(tmp, "beats-rounds"), cuts = [{ op: "add_clip", track: "main", src: join(m, "grey.mp4"), duration: 2 }, { op: "add_clip", track: "main", src: join(m, "grey.mp4"), duration: 2 }];
        api.create(B, { preset: "720p" });
        const bRev = (await applyLatest(B, cuts)).revision;
        const undoB = api.history(B).undo.length;
        process.env.PATH = `${binB}${delimiter}${pathNow}`;
        let b1: any, used = -1, n1 = -1, n2 = -1;
        try {
          rounds = 0;
          b1 = await api.apply(B, [{ op: "snap_to_beats", track: "main", beats: clicks }, { op: "snap_to_beats", track: "main", beats: clicks, every: 2 }, { op: "add_marker", t: 1, label: "m" }], { revision: bRev }); // passed, not read: reading would add loads to the count
          used = rounds; n1 = decodes();
          await applyLatest(B, [{ op: "snap_to_beats", track: "main", beats: clicks, every: 2 }]);
          n2 = decodes();
        } finally { process.env.PATH = pathNow; }
        check("snap_to_beats of an audio file twice and an edit: 2 rounds, one decode, one save; a later call decodes nothing",
          used === 2 && n1 === 1 && n2 === 1 && api.history(B).undo.length === undoB + 2, { used, n1, n2, undo: api.history(B).undo.length - undoB, r: b1.results });
        // a replaced file replaces its entry: the version it had before the last replacement is decoded again, not remembered
        const swap = join(tmp, "swap.wav"), other = join(tmp, "other.wav"), t1 = new Date(1_700_000_000_000), t2 = new Date(1_700_000_100_000);
        ff("-f", "lavfi", "-i", "sine=f=1000:d=12,volume='lt(mod(t,0.5),0.05)':eval=frame", "-ar", "22050", other);
        const place = (from: string, at: Date) => { copyFileSync(from, swap); utimesSync(swap, at, at); };
        const snap = () => applyLatest(B, [{ op: "snap_to_beats", track: "main", beats: swap }]);
        process.env.PATH = `${binB}${delimiter}${pathNow}`;
        const seen: number[] = [];
        try {
          const n0 = decodes();
          place(clicks, t1); await snap(); seen.push(decodes() - n0);
          place(other, t2); await snap(); seen.push(decodes() - n0);
          place(clicks, t1); await snap(); seen.push(decodes() - n0);
          await snap(); seen.push(decodes() - n0);
        } finally { process.env.PATH = pathNow; }
        check("a file replaced twice is decoded at each new version, and an unchanged one is not decoded again", seen.join() === "1,2,3,3", seen);
      }

      // another writer saves between the batch's last load and its save: the batch fails with a conflict that names the writer, the analysis is not kept
      // (the resend runs the engine again), and the resend at the new revision applies
      let saved = false;
      OPS._other_writer = { doc: "test", args: {}, fn: async (p: any) => { if (!saved) { saved = true; await p.save(p.load(), "other edit", "other-agent"); } return {}; } };
      const D2 = join(tmp, "conflict-names"), w2 = started("whisper.calls"), batch = [{ op: "add_captions", transcribe: src, language: "vi" }, { op: "_other_writer" }];
      const made2 = api.create(D2, { preset: "720p" });
      const c: any = await api.apply(D2, batch, { revision: made2.revision }).catch((x) => x);
      check("a writer saving after a slow analysis is a conflict that names it, the engine started once, nothing from the batch is saved",
        c.code === "conflict" && c.message.includes('"other-agent" other edit') && started("whisper.calls") === w2 + 1 && (await api.info(D2)).revision === 1, c.code ? { code: c.code, msg: c.message, whisper: started("whisper.calls") - w2 } : c);
      const resent: any = await api.apply(D2, batch, { revision: c.details?.revision }).catch((x) => x); // the conflict carries the revision to resend at
      check("the resend at the new revision applies, and the analysis runs again", resent.ok === true && resent.revision === 2 && started("whisper.calls") === w2 + 2, resent.code ? { code: resent.code, msg: resent.message } : { rev: resent.revision, whisper: started("whisper.calls") - w2 });
    } finally { Project.prototype.load = load; Date.now = realNow; delete OPS._other_writer; if (was === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = was; }
  }

  // transcribe errors: the media, the range and the engine are checked before anything runs, each error names its cause, and a failed engine
  // reports its own `error:` line, never its usage text. Stand-in engines and a recording ffmpeg on a PATH of their own (no real whisper).
  {
    const E = join(tmp, "asr-err"), tools = join(E, "tools"), ffLog = join(E, "ffmpeg.calls"), asrLog = join(E, "asr.calls"), ffFail = join(E, "ffmpeg.fail"), ffBlock = join(E, "ffmpeg.block");
    mkdirSync(tools, { recursive: true });
    const realFf = realBin("ffmpeg");
    for (const n of ["ffmpeg", "ffprobe"]) fakeBin(tools, n, passThrough(realBin(n)));
    const stubFf = join(E, "ff"), q = JSON.stringify;
    // records each call but -version; with ffFail an extraction (16000 Hz) fails, with ffBlock it runs and then a folder takes the place of a.wav beside its output
    fakeBin(stubFf, "ffmpeg", `${ARGS}const line = args.join(" ");
if (args[0] === "-version") ${passThrough(realFf)}
else {
  fs.appendFileSync(${q(ffLog)}, line + "\\n");
  if (fs.existsSync(${q(ffFail)}) && line.includes("16000")) { process.stderr.write("boom: cannot open the input\\n"); process.exit(1); }
  else if (fs.existsSync(${q(ffBlock)}) && line.includes("16000")) {
    if ((await import("node:child_process")).spawnSync(${q(realFf)}, args, { stdio: "inherit" }).status !== 0) process.exit(1);
    const { dirname, join } = await import("node:path");
    fs.mkdirSync(join(dirname(args.at(-1)), "a.wav")); process.exit(0);
  } else ${passThrough(realFf)}
}`);
    const engine = (dir: string, name: string, body: string) => { fakeBin(dir, name, `(await import("node:fs")).appendFileSync(${q(asrLog)}, ${q(name + "\n")});\n${body}`); return dir; };
    const stderr = (...lines: string[]) => `process.stderr.write(${q(lines.map((l) => l + "\n").join(""))});\n`;
    // whisper.cpp's own output for a language it does not know (exit 0, no json), captured from whisper-cli 1.9.5
    const unknownLanguage = stderr("whisper_lang_id: unknown language 'xx'", "error: unknown language 'xx'", "", "usage: whisper-cli [options] file0 file1 ...", "  -h,        --help                 [default] show this help message and exit");
    const pathWas = process.env.PATH, modelWas = process.env.AGENTCUT_WHISPER_MODEL;
    const withPath = (...dirs: string[]) => { process.env.PATH = [...dirs, tools].join(delimiter); };
    const len = 7.5, src = join(E, "len.wav"), still = join(E, "still.png"), model = join(tmp, "fake.bin");
    ff("-f", "lavfi", "-i", `sine=frequency=300:duration=${len}`, src);
    ff("-f", "lavfi", "-i", "color=c=red:size=64x64", "-frames:v", "1", still);
    const err = async (f: () => Promise<unknown>) => { try { await f(); return {} as any; } catch (e: any) { return e; } };
    const started = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []);
    try {
      process.env.AGENTCUT_WHISPER_MODEL = model;
      const cli = engine(join(E, "cli"), "whisper-cli", "");
      withPath(cli, stubFf);
      let e = await err(() => AN.transcribe(join(E, "missing.wav"), "vi"));
      check("transcribe: a missing file is not_found and names the path", e.code === "not_found" && e.message.includes(join(E, "missing.wav")), e.message);
      e = await err(() => AN.transcribe(still, "vi"));
      check("transcribe: a still image is no_audio", e.code === "no_audio", e.code);
      e = await err(() => AN.transcribe(src, "vi", join(E, "no-such.bin")));
      check("transcribe: a whisper.cpp model path that does not exist is not_found and names the model file", e.code === "not_found" && e.message.includes(join(E, "no-such.bin")), { code: e.code, msg: e.message });
      for (const range of [[30, undefined], [30, 40]] as [number, number | undefined][]) {
        e = await err(() => AN.transcribe(src, "vi", model, range));
        check(`transcribe: a start past the media's end is bad_value and names its length (${range[1] === undefined ? "no end" : "with an end"})`, e.code === "bad_value" && e.message.includes(String(len)), { code: e.code, msg: e.message });
      }
      e = await err(() => AN.transcribe(src, "vi", model, [len, undefined]));
      check("transcribe: a start at the media's end is bad_value too", e.code === "bad_value" && e.message.includes(String(len)), { code: e.code, msg: e.message });
      check("none of these started an extraction or an engine", started(ffLog).length === 0 && started(asrLog).length === 0, { ff: started(ffLog), asr: started(asrLog) });
      writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" a", 200, 500)] }));
      withPath(bin, stubFf); // the stand-in that writes whisper.json
      const open = await AN.transcribe(src, "vi", model, [1, undefined]);
      check("transcribe: a start with no end runs to the media's end, word times in media seconds", open.words[0].start === 1.2 && open.words[0].end === 1.5, open.words);
      writeFileSync(join(tmp, "whisper.json"), JSON.stringify({ result: { language: "vi" }, transcription: [tok(" a", 200, 500), tok(" b", 6300, 6800), tok(" c", 6900, 7200)] }));
      const clamped = await AN.transcribe(src, "vi", model, [1, undefined]);
      check("transcribe: a start with no end clamps like an end at the media's length: a word past it is dropped, one crossing it ends there", clamped.words.map((w: any) => w.text).join() === "a,b" && clamped.words[1].end === len, clamped.words);

      // the extraction: ffmpeg's own message, and no engine start
      writeFileSync(ffFail, "");
      e = await err(() => AN.transcribe(src, "vi", model));
      rmSync(ffFail);
      check("transcribe: a failed extraction reports ffmpeg's message and starts no engine", e.code === "decode_failed" && e.message.includes("boom: cannot open the input") && started(asrLog).length === 0, { code: e.code, msg: e.message });
      // the speech pieces cannot be copied into the wav the engine hears (its path is taken by a directory): decode_failed with the cause, not internal
      const toneThenSilence = join(E, "tone-silence.wav"), heardBefore = started(join(tmp, "whisper.calls")).length;
      ff("-f", "lavfi", "-i", "sine=frequency=300:duration=1", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=2", "-filter_complex", "concat=n=2:v=0:a=1", toneThenSilence);
      writeFileSync(ffBlock, "");
      e = await err(() => AN.transcribe(toneThenSilence, "vi", model));
      rmSync(ffBlock);
      check("transcribe: a failed copy of the speech pieces is decode_failed with its cause, and starts no engine", e.code === "decode_failed" && e.message.includes("cannot prepare the audio extracted") && e.message.includes("EISDIR") && started(join(tmp, "whisper.calls")).length === heardBefore, { code: e.code, msg: e.message });

      // a failed engine: its first error line, or its exit status; usage text is not in the message
      const usage = stderr("usage: whisper-cli [options] file0 file1 ...", "  -h, --help   show this help message and exit"), exit = (n: number) => `process.exitCode = ${n};\n`;
      for (const [label, body, want] of [["an error: line", `${stderr("whisper_init: loading failed", "error: failed to load the model")}${usage}${exit(3)}`, "failed to load the model"], ["no error: line", `${usage}${exit(3)}`, "3"]] as const) {
        withPath(engine(join(E, "cli-fail"), "whisper-cli", body), stubFf);
        e = await err(() => AN.transcribe(src, "vi", model));
        check(`transcribe: a whisper.cpp failure with ${label} is asr_failed with a hint, and the message has no usage text`, e.code === "asr_failed" && e.message.includes(want) && !/usage|--help/.test(e.message) && !!e.hint, { code: e.code, msg: e.message });
      }
      // exit 0 and no output file: a language the engine does not know is bad_value (the value quoted); any other missing output is asr_failed, never internal
      withPath(engine(join(E, "cli-lang"), "whisper-cli", unknownLanguage), stubFf);
      e = await err(() => AN.transcribe(src, "xx", model));
      check("transcribe: whisper.cpp exits 0 with no output for an unknown language: bad_value naming the language", e.code === "bad_value" && e.message.includes("xx") && !/usage/.test(e.message), { code: e.code, msg: e.message });
      withPath(engine(join(E, "cli-none"), "whisper-cli", stderr("error: failed to read the audio")), stubFf);
      e = await err(() => AN.transcribe(src, "xx", model));
      check("transcribe: whisper.cpp exits 0 with no output and no language line: asr_failed with its error line, not internal", e.code === "asr_failed" && e.message.includes("failed to read the audio"), { code: e.code, msg: e.message });
      // python whisper: the model is a name (not checked), a failure gets the same treatment
      delete process.env.AGENTCUT_WHISPER_MODEL;
      withPath(engine(join(E, "py"), "whisper", stderr("Traceback (most recent call last):", "ValueError: Unsupported language: xx") + exit(1)), stubFf);
      e = await err(() => AN.transcribe(src, "xx", "base"));
      check("transcribe: python whisper failing on a language is bad_value naming it, and its model name is not checked as a path", e.code === "bad_value" && e.message.includes("xx") && !/Traceback/.test(e.message), { code: e.code, msg: e.message });
      withPath(engine(join(E, "py-err"), "whisper", stderr("Traceback (most recent call last):", "RuntimeError: ran out of memory") + exit(1)), stubFf);
      e = await err(() => AN.transcribe(src, "vi", "base"));
      check("transcribe: another python whisper failure is asr_failed with its last exception line, not the traceback", e.code === "asr_failed" && e.message.includes("ran out of memory") && !/Traceback/.test(e.message), { code: e.code, msg: e.message });
      withPath(engine(join(E, "py-code"), "whisper", stderr("Traceback (most recent call last):") + exit(1)), stubFf);
      e = await err(() => AN.transcribe(src, "vi", "base"));
      check("transcribe: a python whisper failure with no exception line shows its exit status", e.code === "asr_failed" && e.message.includes("1") && !/Traceback/.test(e.message), { code: e.code, msg: e.message });
      withPath(engine(join(E, "py-none"), "whisper", ""), stubFf);
      e = await err(() => AN.transcribe(src, "vi"));
      check("transcribe: python whisper exiting 0 with no output is asr_failed", e.code === "asr_failed", { code: e.code, msg: e.message });

      // the same state for the error and for capabilities: whisper-cli found, no model -> both say to set the model, and nothing was extracted
      rmSync(ffLog, { force: true }); rmSync(asrLog, { force: true });
      withPath(cli, stubFf);
      e = await err(() => AN.transcribe(src, "vi"));
      const cap = (api.capabilities() as any).engines.transcribe;
      check("whisper-cli without a model: capabilities names no engine, transcribe is missing_dependency, and its hint starts with capabilities' hint, which says to set the model", e.code === "missing_dependency" && cap.available === false && cap.engine === null && e.hint.startsWith(cap.hint) && /srt/.test(e.hint) && cap.hint.includes("AGENTCUT_WHISPER_MODEL") && !cap.hint.includes("brew install"), { code: e.code, hint: e.hint, cap });
      check("  and no extraction or engine ran before the dependency check", started(ffLog).length === 0 && started(asrLog).length === 0, { ff: started(ffLog), asr: started(asrLog) });
      withPath(stubFf);
      e = await err(() => AN.transcribe(src, "vi"));
      const none = (api.capabilities() as any).engines.transcribe;
      check("no engine at all: transcribe is missing_dependency and its hint starts with capabilities' hint, which says to install one", e.code === "missing_dependency" && none.available === false && e.hint.startsWith(none.hint) && /srt/.test(e.hint) && none.hint.includes("install") && started(ffLog).length === 0, { code: e.code, hint: e.hint, none });

      // add_captions reaches the same errors without passing api.transcribe
      process.env.AGENTCUT_WHISPER_MODEL = model;
      withPath(engine(join(E, "cli-lang"), "whisper-cli", unknownLanguage), stubFf);
      const Q = join(E, "proj");
      api.create(Q, { preset: "720p" });
      const was = JSON.stringify((await api.info(Q, "json")).timeline);
      const a: any = await applyLatest(Q, [{ op: "add_captions", transcribe: src, language: "xx" }]).catch((x) => x);
      check("add_captions transcribe with an unknown language is bad_value naming it, and the timeline is unchanged", a.code === "bad_value" && a.message.includes("xx") && JSON.stringify((await api.info(Q, "json")).timeline) === was, { code: a.code, msg: a.message });
    } finally { process.env.PATH = pathWas; if (modelWas === undefined) delete process.env.AGENTCUT_WHISPER_MODEL; else process.env.AGENTCUT_WHISPER_MODEL = modelWas; }
  }

  // capabilities.engines: found by a PATH / env / file lookup, never by starting the binary (fakes record every start)
  {
    const eng = join(tmp, "eng"), started = join(tmp, "eng.started");
    mkdirSync(eng);
    const fake = (dir: string, n: string, extra = "") => fakeBin(dir, n, `${ARGS}fs.appendFileSync(${JSON.stringify(started)}, ${JSON.stringify(n + " ")} + args.join(" ") + "\\n");\n${extra}`);
    for (const n of ["whisper-cli", "piper", "uv"]) fake(eng, n);
    const sysBin = process.platform === "darwin" ? "say" : process.platform === "win32" ? "powershell" : "espeak-ng", engSys = join(tmp, "eng-sys"), engPy = join(tmp, "eng-py"); // separate dirs: PATH decides which of these exist
    fake(engSys, sysBin);
    fake(engPy, "whisper", `if (after("--output_dir")) fs.writeFileSync(after("--output_dir") + "/a.json", ${JSON.stringify('{"language":"vi","text":"Xin chào","segments":[{"words":[{"word":" Xin","start":0.1,"end":0.4},{"word":" chào","start":0.4,"end":0.8}]}]}')});`);
    writeFileSync(join(eng, "ggml.bin"), ""); writeFileSync(join(eng, "v.onnx"), "");
    const keys = ["PATH", "AGENTCUT_WHISPER_MODEL", "AGENTCUT_PIPER_MODEL", "AGENTCUT_UV", "AGENTCUT_TTS_PROVIDER"], was = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const setEnv = (o: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(o)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    const engines = () => ({ transcribe: {}, tts: { providers: [] }, vision: { features: [] }, ...(api.capabilities() as any).engines }) as any; // an absent key fails its checks, not the run
    try {
      setEnv({ PATH: eng, AGENTCUT_WHISPER_MODEL: join(eng, "ggml.bin"), AGENTCUT_PIPER_MODEL: join(eng, "v.onnx"), AGENTCUT_UV: fakePath(join(eng, "uv")), AGENTCUT_TTS_PROVIDER: undefined });
      let e = engines();
      check("engines.transcribe: whisper-cli on PATH + an existing model is available", e.transcribe.available === true && e.transcribe.engine === "whisper-cli" && e.transcribe.model === join(eng, "ggml.bin") && /auto/.test(e.transcribe.languages) && !e.transcribe.hint, e.transcribe);
      check("engines.tts: piper with a model is available, and the default provider are named",
        e.tts.default_provider === "system" && e.tts.providers.find((p: any) => p.name === "piper")?.available === true, e.tts);
      const system = () => engines().tts.providers.find((p: any) => p.name === "system")?.available;
      check("engines.tts: the system provider is not available without its engine on PATH", system() === false);
      setEnv({ PATH: `${eng}${delimiter}${engSys}` });
      check("engines.tts: the system provider is available with its engine on PATH", system() === true);
      setEnv({ PATH: eng });
      check("engines.vision: AGENTCUT_UV pointing at a uv is available, with its ops and the matte_models pointer",
        e.vision.available === true && ["analyze_subject", "auto_reframe", "track_to", "remove_background"].every((o) => e.vision.features.join().includes(o)) && e.vision.matte_models === "see matte_models" && /allow_download/.test(e.vision.models_note), e.vision);
      check("engines.vision: analyze_subject is labelled as running on call, the other three as computed by prepare",
        /runs uv when called/.test(e.vision.features.find((f: string) => f.startsWith("analyze_subject"))) && ["auto_reframe", "track_to", "remove_background"].every((o) => new RegExp(`^${o} .*prepare`).test(e.vision.features.find((f: string) => f.startsWith(o)))), e.vision.features);
      setEnv({ AGENTCUT_UV: undefined });
      check("engines.vision: without AGENTCUT_UV, uv on PATH is used", engines().vision.available === true);
      setEnv({ AGENTCUT_UV: join(eng, "missing-uv") });
      check("engines.vision: AGENTCUT_UV pointing at a missing file is not available", engines().vision.available === false);
      setEnv({ AGENTCUT_WHISPER_MODEL: undefined, AGENTCUT_PIPER_MODEL: join(eng, "missing.onnx") });
      e = engines();
      check("engines.transcribe: a CLI without a model is not available, with a hint", e.transcribe.available === false && e.transcribe.engine === null && e.transcribe.model === null && /^whisper-cli found: set AGENTCUT_WHISPER_MODEL=/.test(e.transcribe.hint), e.transcribe);
      setEnv({ PATH: `${eng}${delimiter}${engPy}` });
      check("engines.transcribe: python whisper on PATH without a model is available, with no model",
        engines().transcribe.available === true && engines().transcribe.engine === "whisper" && engines().transcribe.model === null && !engines().transcribe.hint, engines().transcribe);
      setEnv({ PATH: eng });
      check("engines.tts: piper without its model file is not available, with a hint", e.tts.providers.find((p: any) => p.name === "piper")?.available === false && !!e.tts.providers.find((p: any) => p.name === "piper")?.hint, e.tts);
      setEnv({ AGENTCUT_WHISPER_MODEL: join(eng, "missing.bin") });
      check("engines.transcribe: a model path that does not exist is not available, its engine is still the selected CLI, and the hint does not name a model argument", engines().transcribe.available === false && engines().transcribe.engine === "whisper-cli" && engines().transcribe.model === null && !/argument/.test(engines().transcribe.hint), engines().transcribe);
      check("capabilities started no engine binary (whisper-cli, piper, uv, the system engine, whisper)", !existsSync(started), existsSync(started) && readFileSync(started, "utf8"));
      // transcribe(), python branch: the one start of `whisper` is the transcription itself
      setEnv({ PATH: [eng, engPy, was.PATH].join(delimiter), AGENTCUT_WHISPER_MODEL: undefined });
      const py = await AN.transcribe(join(tmp, "reply.wav"), "vi"), runs = existsSync(started) ? readFileSync(started, "utf8").trim().split("\n") : [];
      check("transcribe (python whisper): started once, for the transcription itself (no probe call)", runs.length === 1 && runs[0].startsWith("whisper ") && runs[0].includes("--word_timestamps") && !runs[0].includes("--help")
        && py.text === "Xin chào" && py.words.map((w: any) => w.text).join() === "Xin,chào", { runs, py });
    } finally { setEnv(was); }
  }
} finally { srv.kill(); }

{
  const { ease } = await import("../src/ease.ts");
  check("an hsl range that only the prototype chain holds is refused", gradeIssues({ hsl: { toString: { hue: 10 } } }).some(([k]) => k === "hsl.toString"));
  check("an easing name that only the prototype chain holds eases linearly", ease("constructor", 0.3) === 0.3, ease("constructor", 0.3));
}
if (process.argv.includes("--keep")) console.log("kept", tmp); else await removeTmp(tmp);
console.log("match_color: exposure, temperature, tint toward a reference (measured on rendered frames)");
{
  const M = join(tmp, "match");
  mkdirSync(M, { recursive: true });
  const enc = (name: string, src: string, vf: string, d = 2) => { const f = join(M, name); ff("-f", "lavfi", "-i", `${src}${src.includes("=") ? ":" : "="}size=320x180:rate=30:duration=${d}`, "-vf", `${vf},format=yuv420p`, "-c:v", "libx264", "-qp", "10", f); return f; };
  // a picture as footage is: tones over a wide range, muted colours that vary across it (flat saturated test patterns are not measured well by three fields)
  const lum = "128+55*sin(X/31)*cos(Y/23)+25*sin((X+2*Y)/17)";
  const scene = "nullsrc", soft = `format=rgb24,geq=r='${lum}+28*sin(X/47)':g='${lum}+18*cos(Y/31)':b='${lum}-8+26*sin((X+Y)/53)',format=rgb24`;
  const off = { exposure: -0.6, temperature: 0.35, tint: -0.15 };
  const ref = enc("ref.mp4", scene, soft), shifted = enc("shifted.mp4", scene, [soft, ...gradeChain(off)].join(","));
  const other = enc("other.mp4", "smptehdbars", "eq=saturation=0.4:contrast=0.5");
  const black = enc("black.mp4", "color=c=0x050505", "null"), white = enc("white.mp4", "color=c=white", "null"), grey = enc("grey.mp4", "color=c=0x777777", "noise=alls=8:allf=t,hue=s=0");
  const Q = join(tmp, "matchproj");
  api.create(Q, { width: 320, height: 180, fps: 30 });
  await applyLatest(Q, [ref, shifted, other, black, white, grey].map((src, i) => ({ op: "add_clip", track: "main", src, id: ["ref", "shifted", "other", "black", "white", "grey"][i] })));
  const clip = (id: string) => api.openProject(Q).load().tracks[0].clips.find((c: any) => c.id === id) as any;
  const run = async (op: Record<string, unknown>) => (await applyLatest(Q, [{ op: "match_color", ...op }])).results[0] as any;
  const shown = async (t: number) => meanRgb((await api.frame(Q, t, { out: join(tmp, "match.png") })).image);
  const apart = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
  const want = await shown(1), had = await shown(3);
  await applyLatest(Q, [{ op: "update_clip", id: "shifted", set: { color: { contrast: 1.05, vibrance: 0.1 } } }]);
  const res = await run({ id: "shifted", to: "ref" }), got = await shown(3);
  const c0 = clip("shifted").color;
  check(`known offsets: the rendered frame goes from ${apart(had, want).toFixed(1)} to ${apart(got, want).toFixed(1)} (mean RGB) from the reference`, apart(got, want) < apart(had, want) / 4 && apart(got, want) < 9 && Math.abs(c0.exposure - 0.6) < 0.15 && Math.abs(c0.temperature + 0.5) < 0.2 && Math.abs(c0.tint - 0.3) < 0.45, { want, had, got, res });
  check("  it reports the difference before and after, and that whole pictures give an estimate", res.changed && res.before.distance > 8 && res.after.distance < res.before.distance / 3 && res.confidence === "estimate" && /estimate/.test(res.warnings[0]), res);
  check("  exposure, temperature and tint are set; the rest of the grade is kept", clip("shifted").color.exposure > 0.3 && clip("shifted").color.temperature < -0.1 && clip("shifted").color.tint > 0.05 && clip("shifted").color.contrast === 1.05 && clip("shifted").color.vibrance === 0.1, clip("shifted").color);
  const first = { ...clip("shifted").color }, again = await run({ id: "shifted", to: "ref" });
  check("  a second run changes nothing", !again.changed && JSON.stringify(clip("shifted").color) === JSON.stringify(first) && /nothing changed/.test(again.warnings.join()), again);
  await api.undo(Q, 2, api.openProject(Q).load().revision);
  check("  one undo step takes the match back", clip("shifted").color.exposure === undefined && clip("shifted").color.contrast === 1.05, clip("shifted").color);
  await applyLatest(Q, [{ op: "update_clip", id: "ref", set: { color: { temperature: 0.5 } } }]);
  const warmed = await shown(1);
  await run({ id: "shifted", to: "ref" });
  check("the reference is matched as it is graded", apart(await shown(3), warmed) < apart(had, warmed) / 3 && apart(await shown(3), warmed) < apart(await shown(3), want), { warmed, got: await shown(3), c: clip("shifted").color });
  await applyLatest(Q, [{ op: "update_clip", id: "ref", set: { color: null } }]);
  const reg = await run({ id: "shifted", to: "ref", region: ["0%", "0%", "50%", "100%"], to_region: [0, 0, 160, 180], times: [2.5, 3.5], to_times: [1] });
  check("regions and times pick what is compared; the confidence says so", reg.confidence === "regions" && !reg.warnings.some((w: string) => /estimate/.test(w)) && reg.after.distance < reg.before.distance / 3, reg);
  const far = await run({ id: "other", to: "ref" });
  check("a different scene keeps to the modest range of an estimate, says low confidence, and never measures worse", far.confidence === "low" && Math.abs(far.set.temperature) <= 0.6 && Math.abs(far.set.tint) <= 0.35 && Math.abs(far.set.exposure) <= 1.2 && far.after.distance <= far.before.distance, far);
  // package_project stores LUT references relative to the project: they are read from there, wherever the process runs
  writeFileSync(join(Q, "same.cube"), ["LUT_3D_SIZE 2", ...[0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b}`)))].join("\n"));
  await applyLatest(Q, [{ op: "update_clip", id: "shifted", set: { filters: [{ type: "lut", path: "same.cube" }] } }]);
  const lut = await api.apply(Q, [{ op: "match_color", id: "shifted", to: "ref" }], { dryRun: true }).then(() => "ok", (e: any) => e.message);
  check("a clip with a project-relative LUT is measured", lut === "ok", lut);
  await applyLatest(Q, [{ op: "update_clip", id: "shifted", set: { filters: null } }]);
  const code = async (op: Record<string, unknown>) => api.apply(Q, [{ op: "match_color", ...op }], { dryRun: true }).then(() => "ok", (e: any) => `${e.code}|${e.hint ?? ""}|${e.message}`);
  for (const [label, op, why] of [["too dark", { id: "black", to: "ref" }, /dark/], ["a dark reference", { id: "ref", to: "black" }, /'black' is too dark/], ["blown out", { id: "white", to: "ref" }, /clipped|black and white/],
    ["black and white", { id: "grey", to: "ref" }, /black and white/], ["a tiny region", { id: "shifted", to: "ref", region: [0, 0, 4, 4] }, /too small/]] as const) {
    const c = await code(op);
    check(`${label}: refused with the reason`, c.startsWith("unmeasurable|") && why.test(c), c);
  }
  // the same refusals as a program reads them: the reason and the clip it is about (the page says them in its language)
  const why = async (op: Record<string, unknown>) => api.apply(Q, [{ op: "match_color", ...op }], { dryRun: true }).then(() => "ok", (e: any) => `${e.toJSON().reason}:${e.toJSON().clip}`);
  const reasons = [await why({ id: "black", to: "ref" }), await why({ id: "ref", to: "black" }), await why({ id: "grey", to: "ref" }), await why({ id: "shifted", to: "ref", region: [0, 0, 4, 4] })];
  check("  and names it and the clip for a program", reasons.join() === "dark:black,dark:black,grey:grey,small:shifted", reasons);
  await applyLatest(Q, [{ op: "add_clip", track: "text", text: "hi", at: 0, duration: 1, id: "tx" }]);
  for (const [op, want] of [[{ id: "tx", to: "ref" }, "bad_type"], [{ id: "shifted", to: "tx" }, "bad_type"], [{ id: "ref", to: "ref" }, "bad_value"], [{ id: "shifted", to: "nope" }, "not_found"],
    [{ id: "shifted" }, "missing_arg"], [{ id: "shifted", to: "ref", region: [0, 0, 400, 10] }, "bad_value"], [{ id: "shifted", to: "ref", times: [0.5] }, "bad_value"], [{ id: "shifted", to: "ref", strength: 1 }, "bad_arg"]] as const) {
    const c = await code(op);
    check(`${JSON.stringify(op)} is ${want}`, c.startsWith(`${want}|`), c);
  }
  await applyLatest(Q, [{ op: "update_track", id: "main", set: { locked: true } }]);
  await applyLatest(Q, [{ op: "update_track", id: "main", set: { locked: false } }, { op: "update_clip", id: "shifted", set: { color: null } }, { op: "update_track", id: "main", set: { locked: true } }]);
  check("a clip on a locked track is refused", (await code({ id: "shifted", to: "other" })).startsWith("locked|"));
}


console.log(failures() ? `\n${failures()} check(s) failed` : "\nall color/tts checks passed");
process.exit(failures() ? 1 : 0);
