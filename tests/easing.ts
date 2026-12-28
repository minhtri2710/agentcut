// Easing on keyframes: the curves, and that the mix, the ducking and the edit ops follow them.
// Run: bun tests/easing.ts          (needs ffmpeg on PATH)
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp } from "./harness.ts";

const tmp = makeTmp("easing-suite");
process.env.AGENTCUT_HOME = join(tmp, "home"); // set before importing the API
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { buildAudio, voiceSpans } = await import("../src/audio.ts");
const { kfValue, speedIntegral, ENTER_EXIT_SECONDS } = await import("../src/anim.ts");
const { ease } = await import("../src/ease.ts");
const { Renderer } = await import("../src/render.ts");
const { ENTER_EXIT, TRANSITIONS } = await import("../src/schema.ts");

const SR = 48000, FRAME = 256;
/** the mono samples (48 kHz) of a file */
function pcmOf(f: string): Float32Array {
  const r = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", f, "-af", "pan=mono|c0=0.5*c0+0.5*c1", "-f", "f32le", "-ar", String(SR), "-"], { maxBuffer: 1 << 28 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
}
const rmsOf = (x: Float32Array, a: number, b: number) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };

const tone = join(tmp, "tone.wav");
ff("-f", "lavfi", "-i", `sine=f=1000:r=${SR}:d=60`, "-ac", "1", tone);

let n = 0;
/** a project with the given ops applied, loudness off */
async function project(ops: any[]) {
  const dir = join(tmp, `p${n++}`);
  api.create(dir, { width: 320, height: 240, fps: 24 });
  await applyLatest(dir, ops);
  return dir;
}
async function mix(dir: string) {
  const p = api.openProject(dir), tl = p.absolutized(p.load()), out = join(dir, `mix${n++}.wav`);
  tl.settings.loudness = null;
  await buildAudio(tl, out);
  return pcmOf(out);
}
const bed = (duration: number) => ({ op: "add_clip", track: "music", src: tone, at: 0, duration });
const volume = (keyframes: any[], id = "aud1") => ({ op: "set_keyframes", id, prop: "volume", keyframes });
const flat = await mix(await project([bed(8)]));
/** the worst distance, over every gain frame of [from, to), between the gain heard and want(t) */
function worstGain(out: Float32Array, want: (t: number) => number, from: number, to: number) {
  let worst = 0, at = 0;
  for (let a = Math.ceil((from * SR) / FRAME) * FRAME; a + FRAME <= to * SR; a += FRAME) {
    const d = Math.abs(rmsOf(out, a, a + FRAME) / rmsOf(flat, a, a + FRAME) - want(a / SR));
    if (d > worst) { worst = d; at = a / SR; }
  }
  return { worst, at };
}
const GAIN_TOL = 0.006; // the 0.005 the pieces are allowed, plus 16-bit rounding
async function follows(label: string, kfs: any[], dur = 4) {
  const out = await mix(await project([bed(dur), volume(kfs)])), r = worstGain(out, (t) => kfValue(kfs, t), 0, dur);
  check(`${label}: the mix follows kfValue in every frame (worst ${r.worst.toFixed(4)} at ${r.at.toFixed(3)}s)`, r.worst < GAIN_TOL, r);
}

const clicks = join(tmp, "clicks.mp4");
ff("-f", "lavfi", "-i", "color=c=black:s=64x64:r=24:d=8", "-f", "lavfi", "-i", `aevalsrc='if(lt(mod(t,0.5),0.02),0.8*sin(2*PI*1000*t),0)':s=${SR}:d=8`, "-c:v", "libx264", "-c:a", "aac", clicks);

console.log("volume easing is heard");
for (const e of ["ease_in", "ease_out", "ease_in_out", "bounce_out", "hold"]) await follows(e, [[0, 0], [3, 1, e]]);
await follows("a custom curve", [[0, 0], [3, 1, [0.16, 1, 0.3, 1]]]);
await follows("a steep custom curve", [[0, 1], [3, 0.1, [1, 0, 0, 1]]]);
{
  const kfs = [[0, 0], [60, 1, [0, 1, 0, 1]]], out = await mix(await project([bed(60), volume(kfs)])), r = worstGain(out, (t) => kfValue(kfs, t), 0, 2);
  check(`a curve that leaves a key almost straight up, over 60 s: followed from the first frame (worst ${r.worst.toFixed(4)} at ${r.at.toFixed(3)}s)`, r.worst < GAIN_TOL, r);
}
await follows("eased fall with a negative key time", [[-1, 1], [2.5, 0.2, "ease_in"]]);
{
  const x = [[0, 1], [3, 0.1, "hold"]], out = await mix(await project([bed(4), volume(x)]));
  const before = rmsOf(out, Math.floor(2.99 * SR), 3 * SR - FRAME) / rmsOf(flat, Math.floor(2.99 * SR), 3 * SR - FRAME);
  check(`hold keeps its value until the key, then steps (${before.toFixed(3)} just before)`, Math.abs(before - 1) < GAIN_TOL, before);
}

console.log("a cut inside an eased segment");
{
  const kfs = [[0, 0], [4, 1, "ease_in_out"]];
  const split = await mix(await project([bed(4), volume(kfs), { op: "split_clip", id: "aud1", at: 1.7 }]));
  const r = worstGain(split, (t) => kfValue(kfs, t), 0, 4);
  check(`split: both halves play the same curve (worst ${r.worst.toFixed(4)})`, r.worst < GAIN_TOL, r);
  const trimmed = await mix(await project([bed(4), volume(kfs), { op: "trim_clip", id: "aud1", trim_start: 1.5 }, { op: "update_clip", id: "aud1", set: { start: 0 } }]));
  const s = worstGain(trimmed, (t) => kfValue(kfs, t + 1.5), 0, 2.5);
  check(`trim_start: the kept part plays the same curve (worst ${s.worst.toFixed(4)})`, s.worst < GAIN_TOL, s);
  const dir = await project([bed(4), volume(kfs), { op: "make_compound", ids: ["aud1"] }]);
  const p = api.openProject(dir), comp = p.load().tracks.flatMap((t: any) => t.clips).find((c: any) => c.type === "compound");
  await applyLatest(dir, [{ op: "trim_clip", id: comp.id, trim_start: 1 }]);
  await applyLatest(dir, [{ op: "update_clip", id: comp.id, set: { start: 0 } }]);
  const c = worstGain(await mix(dir), (t) => kfValue(kfs, t + 1), 0, 3);
  check(`a compound cut inside the segment plays the same curve (worst ${c.worst.toFixed(4)})`, c.worst < GAIN_TOL, c);
}

console.log("a video's sound detached and attached again");
{
  const toneVideo = join(tmp, "tone.mp4");
  ff("-f", "lavfi", "-i", "color=c=black:s=64x64:r=24:d=4", "-i", tone, "-t", "4", "-c:v", "libx264", "-c:a", "aac", toneVideo);
  const kfs = [[0, 0], [3, 1, [0.16, 1, 0.3, 1]]], clip = { op: "add_clip", track: "main", src: toneVideo };
  const plain = await mix(await project([clip]));
  const dir = await project([clip, { op: "set_keyframes", id: "vid1", prop: "volume", keyframes: kfs }]);
  for (const [op, label] of [["detach_audio", "detached"], ["attach_audio", "attached again"]]) {
    await applyLatest(dir, [{ op, id: "vid1" }]);
    const out = await mix(dir);
    let worst = 0;
    for (const t of [0.2, 0.5, 1, 1.7, 2.6, 3.5]) { const a = Math.floor((t * SR) / FRAME) * FRAME; worst = Math.max(worst, Math.abs(rmsOf(out, a, a + FRAME) / rmsOf(plain, a, a + FRAME) - kfValue(kfs, a / SR))); }
    check(`${label}: the sound still follows the curve (worst ${worst.toFixed(4)})`, worst < 0.02, worst);
  }
}

console.log("many eased keys");
{
  const kfs = Array.from({ length: 200 }, (_, i) => [i * 0.25, i % 2 ? 1 : 0.2, i % 4 < 2 ? "ease_in_out" : "bounce_out"]);
  try {
    const out = await mix(await project([bed(50), volume(kfs)]));
    const long = await mix(await project([bed(50)]));
    let worst = 0;
    for (const t of [0.13, 1.6, 12.4, 25.1, 37.77, 49.6]) { const a = Math.floor((t * SR) / FRAME) * FRAME; worst = Math.max(worst, Math.abs(rmsOf(out, a, a + FRAME) / rmsOf(long, a, a + FRAME) - kfValue(kfs, a / SR))); }
    check(`200 eased keys: the mix succeeds and follows them (worst ${worst.toFixed(4)})`, worst < GAIN_TOL, worst);
  } catch (e: any) { check("200 eased keys: the mix succeeds", false, e.message); }
}

console.log("ducking under a voice with an eased volume");
{
  const dir = await project([{ op: "add_clip", track: "music", src: tone, at: 0, duration: 4 }, { op: "add_clip", track: "voice", src: tone, at: 0, duration: 4 },
    volume([[0, 0], [2, 1, "hold"]], "aud2")]);
  const p = api.openProject(dir), spans = voiceSpans(p.absolutized(p.load()));
  check("a voice held silent is not heard until its key, so nothing ducks under it", spans.length === 1 && Math.abs(spans[0][0] - 2) < 0.01, spans);
  const out = await mix(dir), music = rmsOf(out, SR / 2, SR) / rmsOf(flat, SR / 2, SR);
  check(`the music is at full level while that voice is silent (gain ${music.toFixed(3)})`, Math.abs(music - 1) < 0.01, music);
}

console.log("an overshoot may not leave the volume range");
{
  const dir = await project([bed(4)]);
  const refused = async (kfs: any[]) => { try { await applyLatest(dir, [volume(kfs)]); return ""; } catch (e: any) { return String(e.details?.issues?.[0]?.message); } };
  for (const e of ["back_out", "elastic_out", "spring_out"]) {
    check(`${e} from 1 to 0 would be a negative gain: refused`, /takes the volume to -/.test(await refused([[0, 1], [1, 0, e]])));
    check(`${e} from 0 to 4 would pass 4: refused`, /takes the volume to [4-9]\./.test(await refused([[0, 0], [1, 4, e]])));
    check(`${e} inside the range is accepted`, (await refused([[0, 0.5], [1, 1, e]])) === "");
  }
}

// ---------------------------------------------------------------- custom curves: cubic Bezier [x1, y1, x2, y2]
const CURVES: [number, number, number, number][] = [[0.25, 0.1, 0.25, 1], [0.16, 1, 0.3, 1], [0.34, 1.56, 0.64, 1], [1, 0, 0, 1], [0, 1, 0, 1], [1, 0, 1, 1], [0, 2, 1, -1], [0.9, 0, 0.1, 1], [0, 0, 1, 1]];
const SOFT = CURVES[1], PUSH = CURVES[2];

console.log("custom curve values");
{
  // the independent oracle: a Bezier is (x(s), y(s)) with the de Casteljau construction, so the curve at x(s) must be y(s); nothing is solved here
  const lerp = (a: number, b: number, s: number) => a + (b - a) * s;
  const cast = (p1: number, p2: number, s: number) => { const a = lerp(0, p1, s), b = lerp(p1, p2, s), c = lerp(p2, 1, s); return lerp(lerp(a, b, s), lerp(b, c, s), s); };
  for (const c of CURVES) {
    let worst = 0;
    for (let i = 0; i <= 4000; i++) { const s = i / 4000; worst = Math.max(worst, Math.abs(ease(c, cast(c[0], c[2], s)) - cast(c[1], c[3], s))); }
    check(`[${c}] matches the parametric curve at 4001 points (worst ${worst.toExponential(1)}) and starts at 0, ends at 1`, worst < 2e-5 && ease(c, 0) === 0 && ease(c, 1) === 1 && ease(c, -1) === 0 && ease(c, 2) === 1, worst);
  }
}

console.log("every place that takes an easing takes a curve, and it moves the picture");
const shape = (extra: any) => ({ op: "add_clip", track: "overlay", type: "shape", shape: "star", fill: "#ff8800", at: 0, duration: 2, size: [80, 80], ...extra });
const places: [string, (e: unknown) => any[]][] = [
  ["keyframe [t, v, easing]", (e) => [shape({ keyframes: { x: [[0, 40], [2, 280, e]] } })]],
  ["keyframe {t, v, ease}", (e) => [shape({ keyframes: { x: [{ t: 0, v: 40 }, { t: 2, v: 280, ease: e }] } })]],
  ["enter.ease", (e) => [shape({ enter: { type: "slide_up", duration: 1, ease: e } })]],
  ["exit.ease", (e) => [shape({ exit: { type: "slide_up", duration: 1, ease: e } })]],
  ["transition.ease", (e) => [{ op: "add_clip", track: "main", type: "color", color: "#203060", duration: 1 }, { op: "add_clip", track: "main", type: "color", color: "#c04020", duration: 1, transition: { type: "slide_left", duration: 0.8, ease: e } }]],
  ["reveal.ease", (e) => [{ op: "add_clip", track: "text", text: "A curve for letters", at: 0, duration: 2, reveal: { ease: e, stagger: 0.02, duration: 1.5 } }]],
];
async function pixels(dir: string, times: number[]) {
  const p = api.openProject(dir), r = new Renderer(p.absolutized(p.load())), out: Buffer[] = [];
  for (const t of times) out.push(Buffer.from((await r.frame(t)).data()));
  return Buffer.concat(out);
}
for (const [where, make] of places) {
  try {
    const times = [0.3, 0.6, 1.3, 1.7], curve = await pixels(await project(make(SOFT)), times), lin = await pixels(await project(make("linear")), times);
    check(`${where}: accepted, and drawn unlike linear`, !curve.equals(lin));
  } catch (e: any) { check(`${where}: accepted`, false, e.details?.issues?.[0]?.message ?? e.message); }
}

console.log("wrong values are refused with a hint");
{
  const bad: [string, unknown][] = [["3 numbers", [0, 0, 1]], ["5 numbers", [0, 0, 1, 1, 1]], ["x1 above 1", [1.01, 0, 1, 1]], ["x2 below 0", [0, 0, -0.1, 1]], ["y1 above 2", [0, 2.01, 1, 1]],
    ["y2 below -1", [0, 0, 1, -1.01]], ["a string number", ["0.1", 0, 1, 1]], ["a null", [null, 0, 1, 1]], ["CSS text", "cubic-bezier(0,0,1,1)"], ["a number", 0.5], ["an object", { x1: 0 }]];
  for (const [where, make] of places) {
    const accepted: string[] = [];
    for (const [what, v] of bad) {
      try { await project(make(v)); accepted.push(what); }
      catch (e: any) { const i = e.details?.issues?.[0]; if (!/x1, y1, x2, y2/.test(`${i?.hint} ${i?.message}`)) accepted.push(`${what}: ${i?.message ?? e.message}`); }
    }
    check(`${where}: ${bad.length} wrong values refused, each naming [x1, y1, x2, y2]`, !accepted.length, accepted);
  }
}

console.log("a curve's overshoot obeys the property's limits");
{
  const over = [0.3, 1.8, 0.6, 1];
  for (const [prop, from, to] of [["opacity", 0, 1], ["scale", 1, 0], ["volume", 1, 0], ["speed", 8, 1], ["focus_x", 0, 1], ["blur", 10, 0]] as const) {
    const make = (kfs: any[]) => project(prop === "volume" ? [bed(2), volume(kfs)]
      : prop === "speed" || prop === "focus_x" ? [{ op: "add_clip", track: "main", src: join(tmp, "clicks.mp4"), duration: 1 }, { op: "set_keyframes", id: "vid1", prop, keyframes: kfs }]
        : [shape({ keyframes: { [prop]: kfs } })]);
    const said = await make([[0, from], [1, to, over]]).then(() => "", (e: any) => String(e.details?.issues?.[0]?.message));
    check(`${prop} ${from} -> ${to} with [${over}] is refused`, said.includes(`takes the ${prop} to`), said);
  }
  const ok = await project([shape({ keyframes: { opacity: [[0, 0.2], [1, 0.6, over]], x: [[0, 40], [1, 280, over]], rotation: [[0, 0], [1, 90, over]] } })]).then(() => "", (e: any) => e.message);
  check("inside the limits, and on a property without one, it is accepted", ok === "", ok);
}

console.log("edits keep the curve");
{
  const kfs = [[0, 40], [2, 280, PUSH]], times = Array.from({ length: 41 }, (_, i) => i / 20);
  const base = [shape({ keyframes: { x: kfs, rotation: [[0, 0], [2, 90, SOFT]] } })];
  const xOf = async (dir: string, id: string, t: number) => { const c = (await api.info(dir, "json")).timeline.tracks.flatMap((x: any) => x.clips).find((c: any) => c.id === id); return kfValue(c.keyframes.x, t); };
  const same = async (dir: string, id: string, map: (t: number) => number, lo = 0, hi = 2) => {
    let worst = 0;
    for (const t of times.filter((t) => t >= lo && t <= hi)) worst = Math.max(worst, Math.abs(await xOf(dir, id, t - lo) - kfValue(kfs, map(t))));
    return worst;
  };
  const added = async (dir: string, ops: any[]) => { const r: any = await applyLatest(dir, ops); return r.results[0]; };
  const id = async (dir: string) => (await api.info(dir, "json")).timeline.tracks.find((t: any) => t.id === "overlay").clips[0].id;
  let d = await project(base); const a = await id(d);
  await added(d, [{ op: "split_clip", id: a, at: 0.7 }]);
  const clips = (await api.info(d, "json")).timeline.tracks.find((t: any) => t.id === "overlay").clips;
  const l = await same(d, clips[0].id, (t) => t, 0, 0.7), r = await same(d, clips[1].id, (t) => t, 0.7, 2);
  check(`split: both halves move as the whole clip did (worst ${Math.max(l, r).toExponential(1)} px)`, Math.max(l, r) < 1e-3, [l, r]);
  d = await project(base); await added(d, [{ op: "trim_clip", id: a.replace(/.*/, await id(d)), trim_start: 0.5 }]);
  const tr = await same(d, await id(d), (t) => t, 0.5, 2);
  check(`trim_start: the kept part moves the same (worst ${tr.toExponential(1)} px)`, tr < 1e-3, tr);
  d = await project(base); await added(d, [{ op: "duplicate_clip", id: await id(d), at: 3 }]);
  const two = (await api.info(d, "json")).timeline.tracks.find((t: any) => t.id === "overlay").clips;
  check("duplicate_clip copies the curve", JSON.stringify(two[1].keyframes) === JSON.stringify(two[0].keyframes) && JSON.stringify(two[1].keyframes.x[1][2]) === JSON.stringify(PUSH), two[1].keyframes);
  d = await project([{ op: "add_clip", track: "main", src: join(tmp, "clicks.mp4"), duration: 4 }, { op: "set_keyframes", id: "vid1", prop: "x", keyframes: kfs }]);
  await added(d, [{ op: "update_clip", id: "vid1", set: { speed: 2 } }]);
  const sp = await same(d, "vid1", (t) => t * 2, 0, 1);
  check(`a speed edit retimes the keys and keeps the curve (worst ${sp.toExponential(1)} px)`, sp < 1e-3, sp);
  await added(d, [{ op: "update_clip", id: "vid1", set: { reverse: true } }]);
  check("reverse leaves the curve on the clip", JSON.stringify((await api.info(d, "json")).timeline.tracks[0].clips[0].keyframes.x[1][2]) === JSON.stringify(PUSH));
  d = await project(base); const before = JSON.stringify((await api.info(d, "json")).timeline.tracks);
  await added(d, [{ op: "set_keyframes", id: await id(d), prop: "x", keyframes: [[0, 40], [2, 280, SOFT]] }]);
  await api.undo(d, 1, (await api.info(d, "json")).revision);
  check("one undo brings the earlier curve back", JSON.stringify((await api.info(d, "json")).timeline.tracks) === before);
}

console.log("a speed ramp on a custom curve");
{
  const ramp = [[0, 0.5], [3, 2, SOFT]];
  const d = await project([{ op: "add_clip", track: "main", src: join(tmp, "clicks.mp4"), duration: 3 }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: ramp }]);
  const clip = () => api.info(d, "json").then((i: any) => i.timeline.tracks[0].clips);
  check("the ramp leaves the clip's length", (await clip())[0].duration === 3);
  let used = 0;
  for (let i = 0; i < 30000; i++) used += (0.5 + 1.5 * ease(SOFT, (i + 0.5) / 30000)) * (3 / 30000);
  check(`it uses ${speedIntegral(ramp, 3).toFixed(4)} s of source, the curve's area`, Math.abs(speedIntegral(ramp, 3) - used) < 1e-3, used);
  await applyLatest(d, [{ op: "split_clip", id: "vid1", at: 1.2 }]);
  const [l, r] = await clip();
  check(`split: the right half starts where the left ends in the source and ramps on (${r.in})`, Math.abs(r.in - speedIntegral(ramp, 1.2)) < 1e-3 && Math.abs(speedIntegral(r.keyframes.speed, r.duration) - (speedIntegral(ramp, 3) - speedIntegral(ramp, 1.2))) < 2e-3 && l.duration + r.duration === 3, [r.in, r.keyframes]);
}

console.log("a curve that undershoots and overshoots draws every animation");
{
  const wild = [0.5, -1, 0.5, 2], broke: string[] = [];
  for (const kind of [...ENTER_EXIT, ...TRANSITIONS]) {
    const trans = (TRANSITIONS as readonly string[]).includes(kind) && !(ENTER_EXIT as readonly string[]).includes(kind);
    for (const k of trans ? ["transition"] : (TRANSITIONS as readonly string[]).includes(kind) ? ["transition", "enter"] : ["enter"]) {
      const ops = k === "transition" ? [{ op: "add_clip", track: "main", type: "color", color: "#203060", duration: 1 }, { op: "add_clip", track: "main", type: "color", color: "#c04020", duration: 1, transition: { type: kind, duration: 0.8, ease: wild } }]
        : [{ op: "add_clip", track: "text", text: "Wild curve", at: 0, duration: 2, enter: { type: kind, duration: ENTER_EXIT_SECONDS, ease: wild }, exit: { type: kind, duration: ENTER_EXIT_SECONDS, ease: wild } }];
      try { await pixels(await project(ops), Array.from({ length: 21 }, (_, i) => i * 0.095)); } catch (e: any) { broke.push(`${k} ${kind}: ${e.message}`); }
    }
  }
  check("every enter/exit and transition kind renders with it", !broke.length, broke);
}

console.log("the preview frame is the rendered frame");
{
  const d = await project([{ op: "add_clip", track: "main", type: "color", color: "#101820", duration: 2 }, shape({ keyframes: { x: [[0, 40], [2, 280, PUSH]] }, enter: { type: "pop", ease: PUSH } })]);
  await api.render(d, { out: join(d, "out.mp4") });
  for (const n of [8, 30]) {
    const still = await api.frame(d, n / 24, { out: join(d, `still${n}.png`), scale: 1 }) as any;
    const raw = (args: string[]) => spawnSync("ffmpeg", ["-v", "error", "-nostdin", ...args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 26 }).stdout;
    const a = raw(["-i", still.path ?? join(d, `still${n}.png`)]), b = raw(["-i", join(d, "out.mp4"), "-vf", `select=eq(n\\,${n})`]);
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    check(`frame ${n}: mean channel difference ${(sum / a.length).toFixed(2)}`, a.length === b.length && a.length > 0 && sum / a.length < 2);
  }
}

console.log("an agent finds it; export says what it drops");
{
  for (const search of ["bezier", "custom easing", "curve"]) check(`ops search '${search}' finds set_keyframes`, JSON.stringify(api.opsDoc({ search })).includes("set_keyframes"));
  const d = await project([{ op: "add_clip", track: "main", src: join(tmp, "clicks.mp4"), duration: 2 }, { op: "add_clip", track: "main", src: join(tmp, "clicks.mp4"), duration: 2, transition: { type: "crossfade", duration: 0.5, ease: SOFT } }]);
  const r: any = await api.exportTimeline(d, { format: "fcpxml", out: join(d, "cut.fcpxml") });
  check("a transition's easing is named as not carried", r.approximated.some((x: any) => x.type === "transition" && /easing/.test(x.reason)), r.approximated);
}

console.log("speed keyframes are eased in the sound too");
{
  const kfs = [[0, 0.5], [3, 2, "ease_in"]];
  const out = await mix(await project([{ op: "add_clip", track: "main", src: clicks, duration: 3 }, { op: "set_keyframes", id: "vid1", prop: "speed", keyframes: kfs }]));
  const heard: number[] = [];
  for (let i = 0, last = -SR; i < out.length; i++) if (Math.abs(out[i]) > 0.2) { if (i - last > SR / 10) heard.push(i / SR); last = i; }
  const off = heard.map((t) => Math.abs(speedIntegral(kfs, t) - Math.round(speedIntegral(kfs, t) * 2) / 2));
  check(`${heard.length} clicks land where the eased ramp puts them (worst ${(Math.max(...off) * 1000).toFixed(0)} ms of source)`, heard.length >= 4 && Math.max(...off) < 0.05, off);
}

removeTmp(tmp);
console.log(failures() ? `\n${failures()} easing checks failed` : "\nall easing checks passed");
process.exit(failures() ? 1 : 0);
