// Subject-aware text placement (src/compose.ts, suggest_layout): synthetic pictures with known subjects (a fake vision helper reports the face boxes
// and salient points each file holds), vertical and landscape, long EN/VI text that wraps, a moving subject, a cut with a transition, a protected region,
// contrast on a half-black half-white picture, a non-human (low-score) face, keyframed text, nothing cached; the batch applies as one undo step, a
// stale revision is a conflict, a second run moves nothing (stable), review then finds no text_over_face, and the before|after preview is drawn.
// Run: bun tests/compose.ts [--keep]          (needs ffmpeg on PATH)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakePath, writeFake } from "./fake-bin.ts";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli, undoLatest } from "./harness.ts";

const tmp = makeTmp("compose");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const t0 = performance.now();

// the fake helper: a subject per file, by name. face_mid: a face at the centre; face_top: near the top; moving: a face that walks down
// (0.45 to 0.75 of its height, 0.2 tall: the band above it stays free); full: a face filling the frame; pet: a low-score face (a non-human face found by a human-face detector); sal: no face, a salient point at the centre
const calls = join(tmp, "calls.log");
writeFake(fakePath(join(tmp, "fake-uv")), `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const job = JSON.parse(process.argv.at(-1));
appendFileSync(${JSON.stringify(calls)}, job.cmd + "\\n");
const n = job.fps ? Math.max(2, Math.round((job.duration ?? 4) * job.fps)) : 1;
const name = basename(job.path);
const face = (x, y, w, h, score = 0.95) => ({ kind: "face", x, y, w, h, score, faces: 1 });
const at = (i) => name.startsWith("face_mid") ? face(0.5, 0.5, 0.4, 0.25) : name.startsWith("face_top") ? face(0.5, 0.22, 0.4, 0.2)
  : name.startsWith("moving") ? face(0.5, 0.45 + (0.3 * i) / Math.max(1, n - 1), 0.4, 0.2) : name.startsWith("full") ? face(0.5, 0.5, 1, 1)
  : name.startsWith("pet") ? face(0.5, 0.5, 0.4, 0.25, 0.66) : name.startsWith("wide_left") ? face(0.3, 0.5, 0.25, 0.4)
  : name.startsWith("sal") ? { kind: "saliency", x: 0.5, y: 0.5, score: 0.4 } : { kind: "none", score: 0 };
process.stdout.write(JSON.stringify({ samples: Array.from({ length: n }, (_, i) => ({ t: +((job.start ?? 0) + i / (job.fps ?? 6)).toFixed(4), ...at(i) })) }));
`);
process.env.AGENTCUT_UV = fakePath(join(tmp, "fake-uv"));
const FACE = "face_detection_yunet_2023mar";
mkdirSync(join(tmp, "cache", "models", FACE), { recursive: true }); writeFileSync(join(tmp, "cache", "models", FACE, FACE + ".onnx"), "");
const nCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);

const m = join(tmp, "media");
mkdirSync(m, { recursive: true });
const clip = (name: string, color: string, size = "540x960", d = 3) => { ff("-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=30:d=${d}`, "-pix_fmt", "yuv420p", join(m, name)); return join(m, name); };
const files = {
  // distinct colours: the analysis cache is keyed by the file's content, so two files that encode alike would share one
  mid: clip("face_mid.mp4", "0x406080"), top: clip("face_top.mp4", "0x804020"), moving: clip("moving.mp4", "0x208040"), full: clip("full.mp4", "0x602060"),
  pet: clip("pet.mp4", "0x606020"), sal: clip("sal.mp4", "0x206060"), none: clip("none_cached.mp4", "0x303030"), wide: clip("wide_left.mp4", "0x705030", "960x540"),
};
// top half black, bottom half white: white text with no box of its own is readable only on the top half
ff("-f", "lavfi", "-i", "color=c=white:s=540x960:r=30:d=3", "-vf", "drawbox=x=0:y=0:w=540:h=480:color=black:t=fill", "-pix_fmt", "yuv420p", join(m, "halves.mp4"));
const BOX = { font_size: 70, color: "#111111", background: { color: "#ffffff", padding: 30, radius: 40 } };

async function project(name: string, preset: string, main: any[], texts: any[]) {
  const P = join(tmp, name);
  api.create(P, { preset });
  await applyLatest(P, [...main.map((c, i) => ({ op: "add_clip", track: "main", duration: 3, id: "v" + (i + 1), ...c })), ...texts.map((t) => ({ op: "add_clip", track: "text", ...t }))]);
  for (const c of main) if (!String(c.src).includes("none_cached") && !String(c.src).includes("halves")) await api.analyze.subject(c.src, 6, false, P);
  return P;
}
const rowOf = (r: any, id: string) => r.clips.find((c: any) => c.id === id);
const within = (b: number[], H: number) => b[1] >= 0.1 * H - 1 && b[1] + b[3] <= 0.8 * H + 1;

console.log("vertical: a title over the face moves off it, as one undoable batch");
{
  const P = await project("v-mid", "reels", [{ src: files.mid }], [{ text: "Mimi hồi bé xíu", at: 0.2, duration: 2.5, y: "50%", id: "t1", ...BOX }]);
  const c0 = nCalls(), r: any = await api.suggestLayout(P, { preview: true }), row = rowOf(r, "t1");
  check("the text over the face is a move, with the face measured where it is and clear where it goes, inside the safe area",
    row.status === "move" && row.current.over_face === 1 && row.suggested.over_face === 0 && within(row.suggested.box, 1920) && /over the face/.test(row.reason)
      && r.ops.length === 1 && r.ops[0].op === "update_clip" && r.ops[0].id === "t1" && Object.keys(r.ops[0].set).join() === "y", row);
  check("  read from the cached analyses only: no helper run", nCalls() === c0, nCalls() - c0);
  const pic = r.previews?.[0];
  check("  preview: a before | after picture of the move is written (two frames side by side)", pic?.id === "t1" && existsSync(pic.image) && readFileSync(pic.image).length > 5000, r.previews);
  const before: any = await api.info(P, "json");
  await applyLatest(P, r.ops);
  const after: any = await api.info(P, "json"), t1 = after.timeline.tracks.find((x: any) => x.id === "text").clips[0];
  check("  applied: one revision, the y it suggested", after.revision === before.revision + 1 && t1.y === r.ops[0].set.y, { y: t1.y });
  const rv: any = await api.review(P, { black: false });
  check("  review then finds no text_over_face", !rv.findings.some((f: any) => f.type === "text_over_face") && rv.checked.faces.clips === 1, rv.findings);
  const again: any = await api.suggestLayout(P);
  check("  a second run moves nothing (stable: no jitter between runs)", again.ops.length === 0 && rowOf(again, "t1").status === "ok", rowOf(again, "t1"));
  await undoLatest(P);
  const undone: any = await api.info(P, "json");
  check("  undo restores the place it had", undone.timeline.tracks.find((x: any) => x.id === "text").clips[0]?.y === "50%");
  const stale = await api.apply(P, r.ops, { revision: before.revision - 1 }).catch((e: any) => e);
  check("  the batch at an older revision is a conflict, never a silent write", stale.code === "conflict", stale.code);
}

console.log("two titles over one face: each counts where the other was placed, so their suggested boxes do not overlap");
{
  const P = await project("two-titles", "reels", [{ src: files.mid }], [{ text: "FIRST", at: 0, duration: 3, y: "50%", id: "t1", ...BOX }, { text: "SECOND", at: 0, duration: 3, y: "50%", id: "t2", ...BOX }]);
  const r: any = await api.suggestLayout(P), a = rowOf(r, "t1"), b = rowOf(r, "t2");
  const box = (row: any) => row.suggested?.box ?? row.current.box, [p, q] = [box(a), box(b)];
  const shared = Math.max(0, Math.min(p[0] + p[2], q[0] + q[2]) - Math.max(p[0], q[0])) * Math.max(0, Math.min(p[1] + p[3], q[1] + q[3]) - Math.max(p[1], q[1]));
  check("both leave the face, and the second is placed clear of where the first moved to", a.status === "move" && b.status === "move" && shared === 0 && !(b.suggested?.crowds ?? []).length, { t1: a.suggested ?? a.status, t2: b.suggested ?? b.status, shared });
}

console.log("stable where it fits");
{
  const P = await project("v-ok", "reels", [{ src: files.mid }], [{ text: "Đã ổn", at: 0, duration: 2, y: "22%", id: "t1", ...BOX }]);
  const a: any = await api.suggestLayout(P), b: any = await api.suggestLayout(P);
  check("a text clear of the face stays where it is, the same answer twice", rowOf(a, "t1").status === "ok" && !a.ops.length && JSON.stringify(a.clips) === JSON.stringify(b.clips), rowOf(a, "t1"));
}

console.log("moving subject, long wrapped text (EN and VI)");
{
  const vi = "Ai mà giận nổi đôi mắt tròn xoe này khi bé con cứ nhìn mình mãi như vậy cả buổi chiều", en = "Who could stay angry at these round eyes when she keeps looking at you all afternoon long";
  const P = await project("v-move", "reels", [{ src: files.moving }], [{ text: vi, at: 0, duration: 3, y: "50%", id: "vi", ...BOX }]);
  const r: any = await api.suggestLayout(P), row = rowOf(r, "vi");
  check("a face walking down from 45% to 75% of the height: one place for the whole clip, clear of it in every sample, inside the safe area",
    row.status === "move" && row.suggested.over_face === 0 && within(row.suggested.box, 1920) && r.ops.length === 1 && !r.ops[0].set.keyframes, row);
  check("  the box measured is the wrapped one (several lines, the renderer's own bounds)", row.suggested.box[3] > 2.5 * 70, row.suggested.box);
  await applyLatest(P, [{ op: "update_clip", id: "vi", set: { text: en } }]);
  const e: any = await api.suggestLayout(P), er = rowOf(e, "vi");
  check("  the English text is measured by its own wrap and placed clear too", er.status === "move" && er.suggested.over_face === 0 && within(er.suggested.box, 1920), er);
}

console.log("no fit: a face fills the frame");
{
  const P = await project("v-full", "reels", [{ src: files.full }], [{ text: "Không còn chỗ", at: 0, duration: 2, y: "50%", id: "t1", ...BOX }]);
  const r: any = await api.suggestLayout(P), row = rowOf(r, "t1");
  check("no place is clear: no_fit with the reason and what to do, and no op", row.status === "no_fit" && !r.ops.length && /over the face/.test(row.reason) && !!row.hint && /nothing moves/.test(r.next), row);
}

console.log("transition: the subjects of both shots count");
{
  const P = await project("v-trans", "reels", [{ src: files.top }, { src: files.mid, transition: { type: "crossfade", duration: 0.5 } }],
    [{ text: "Qua cảnh", at: 2, duration: 2, y: "50%", id: "t1", ...BOX }]);
  const r: any = await api.suggestLayout(P), row = rowOf(r, "t1");
  check("a text across the cut is placed clear of the face in both shots", row.status === "move" && row.suggested.over_face === 0 && row.suggested.box[1] > 0.22 * 1920 + 0.1 * 1920 * 0.5 && within(row.suggested.box, 1920), row);
}

console.log("protected region");
{
  const P = await project("v-prot", "reels", [{ src: files.sal }], [{ text: "Logo ở đây", at: 0, duration: 2, y: "30%", id: "t1", ...BOX }]);
  const free: any = await api.suggestLayout(P, { protect: [] });
  const r: any = await api.suggestLayout(P, { protect: [{ region: [0, 0.2, 1, 0.2], start: 0, end: 3 }] }), row = rowOf(r, "t1");
  check("a text over a region the person protects moves off it; without it, it stays", rowOf(free, "t1").status === "ok" && row.status === "move" && row.current.protected
    && !row.suggested.protected && (row.suggested.box[1] >= 0.4 * 1920 || row.suggested.box[1] + row.suggested.box[3] <= 0.2 * 1920), row);
  const later: any = await api.suggestLayout(P, { protect: [{ region: [0, 0.2, 1, 0.2], start: 5, end: 6 }] });
  check("  a region protected only while the text is not on screen does not move it", rowOf(later, "t1").status === "ok", rowOf(later, "t1"));
  const bad = await api.suggestLayout(P, { protect: [{ region: [0.5, 0.5, 0.8, 0.2] } as any] }).catch((e: any) => e);
  check("  a region outside the frame is refused", bad.code === "bad_value", bad.code);
  const sal = rowOf(free, "t1");
  check("  a salient point (no face) is named as a point of unknown extent", sal.subject.seen.join() === "saliency" && sal.notes.some((n: string) => /salient region's centre/.test(n)), sal.notes);
}

console.log("contrast");
{
  const P = await project("v-contrast", "reels", [{ src: join(m, "halves.mp4") }], [{ text: "Chữ trắng", at: 0, duration: 2, y: "65%", id: "t1", color: "#ffffff", font_size: 80 }]);
  const r: any = await api.suggestLayout(P), row = rowOf(r, "t1");
  check("white text with no box on the white half moves to the dark half, its contrast measured on the picture", row.status === "move" && row.current.contrast < 1.5
    && row.suggested.contrast >= 3 && row.suggested.box[1] + row.suggested.box[3] <= 0.5 * 1920 + 2, { cur: row.current, sug: row.suggested });
  check("  a clip with no cached analysis is named as not checked, and nothing ran", row.notes.some((n: string) => /not checked against v1/.test(n)), row.notes);
  await applyLatest(P, [{ op: "update_clip", id: "t1", set: { background: { color: "#000000cc" } } }]);
  const boxed: any = rowOf(await api.suggestLayout(P), "t1");
  check("  with its own dark box it is readable anywhere: it stays, and says why", boxed.status === "ok" && boxed.notes.some((n: string) => /background box/.test(n)), boxed);
}

console.log("non-human subject");
{
  const P = await project("v-pet", "reels", [{ src: files.pet }], [{ text: "Bé cún", at: 0, duration: 2, y: "50%", id: "t1", ...BOX }]);
  const row = rowOf(await api.suggestLayout(P), "t1");
  check("a low-score face is avoided but disclosed as uncertain (a human-face detector), never called a pet detection",
    row.status === "move" && row.subject.face_score_min < 0.9 && row.notes.some((n: string) => /trained on human faces/.test(n)) && !/\b(pet|dog|animal)s? detect/i.test(JSON.stringify(row)), row);
}

console.log("landscape");
{
  const P = await project("l-wide", "landscape", [{ src: files.wide }], [{ text: "Hi", at: 0, duration: 2, y: "50%", x: "30%", id: "t1", ...BOX }]);
  const r: any = await api.suggestLayout(P), row = rowOf(r, "t1");
  check("16:9: a short title over a face on the left is moved clear of it, inside the title area (no app UI zones)", row.status === "move" && row.suggested.over_face === 0
    && row.suggested.box[0] >= 0.05 * 1920 - 1 && row.suggested.box[0] + row.suggested.box[2] <= 0.95 * 1920 + 1 && !row.suggested.unsafe.length, row);
}

console.log("framing: the subject is read through the clip's own focus (auto_reframe's keyframes)");
{
  // a 16:9 source with a face at 30% of its width, in a 9:16 canvas (cover): which part of the picture shows is the focus, so the same title is clear or over the face by framing alone
  const place = (name: string, clipExtra: object) => project(name, "reels", [{ src: files.wide, ...clipExtra }], [{ text: "Mimi", at: 0, duration: 2, y: "50%", id: "t1", ...BOX }]);
  const centred = rowOf(await api.suggestLayout(await place("f-centre", {})), "t1");
  const followed = rowOf(await api.suggestLayout(await place("f-follow", { focus: [0.3, 0.5] })), "t1");
  const keyed = rowOf(await api.suggestLayout(await place("f-keys", { keyframes: { focus_x: [[0, 0.3], [3, 0.3]], focus_y: [[0, 0.5], [3, 0.5]] } })), "t1");
  check("a face the centred crop cuts away is not under the title; framed on it (focus) the same title is over it and moves, the same for focus keyframes",
    centred.current.over_face < followed.current.over_face && followed.current.over_face === 1 && followed.status === "move" && keyed.current.over_face === 1 && keyed.status === "move" && keyed.suggested.over_face === 0, { centred: centred.current, followed: followed.current, keyed: keyed.current });
}

console.log("left alone");
{
  const P = await project("v-kf", "reels", [{ src: files.mid }], [{ text: "Theo", at: 0, duration: 2, id: "t1", ...BOX, keyframes: { y: [[0, 900], [2, 1000]] } }]);
  const row = rowOf(await api.suggestLayout(P), "t1");
  check("a text whose place is keyframed (track_to) is skipped, with the reason", row.status === "skipped" && /keyframed/.test(row.reason), row);
  const none = await api.suggestLayout(P, { ids: ["v1"] }).catch((e: any) => e);
  check("  ids that are not text/captions are refused", none.code === "not_found", none.code);
}

console.log("CLI");
{
  const P = join(tmp, "v-mid");
  const r = runCli(["layout", "-p", P, "--ids", "t1"], { author: undefined });
  check("agentcut layout prints the suggestion as one JSON object", r.status === 0 && r.json?.ok === true && Array.isArray(r.json.clips) && Array.isArray(r.json.ops), r.stdout.slice(0, 300) + r.stderr.slice(0, 300));
  const bad = runCli(["layout", "-p", P, "--protect", "[nope"], { author: undefined });
  check("  --protect that is not JSON is bad_json", bad.json?.error?.code === "bad_json", bad.stdout.slice(0, 200));
}

console.log(`\n${failures() ? `✗ ${failures()} failure(s)` : "✓ all compose checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
if (!process.argv.includes("--keep")) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
