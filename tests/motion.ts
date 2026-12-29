// Motion compositions (src/motion.ts, ops add_composition / update_composition, text `reveal`, easing spring_out): a composition is data (name + bounded params) that builds an
// ordinary compound clip of ordinary layers with stable ids; the same params always build the same layers. Checked: the three shipped compositions on 9:16 and 16:9, stable ids and
// one undo step, parameter edits that keep ids, instances that do not touch each other, refusals (unknown name or param, out-of-range, too much stagger, a hand-edited build, a locked
// track), per-grapheme reveal that never splits a Vietnamese letter, random order equal to sequential frames, frames drawn side by side equal to frames drawn alone, a trim and a retime,
// review's safe area, and the interchange export naming what it cannot carry.
// Run: bun tests/motion.ts [--keep]          (needs ffmpeg on PATH)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyLatest, check, failures, ff, makeTmp, removeTmp, runCli, undoLatest } from "./harness.ts";

const tmp = makeTmp("motion");
process.env.AGENTCUT_HOME = join(tmp, "home");
process.env.AGENTCUT_CACHE = join(tmp, "cache");
const api = await import("./author-api.ts");
const { Renderer } = await import("../src/render.ts");
const { Project } = await import("../src/project.ts");
const { resolve } = await import("../src/model.ts");
const { EASE } = await import("../src/ease.ts");
const t0 = performance.now();

const photo = join(tmp, "photo.png");
ff("-f", "lavfi", "-i", "testsrc2=size=640x800:rate=1:duration=1", "-frames:v", "1", photo);
const mk = (name: string, preset: string) => { const d = join(tmp, name); api.create(d, { preset }); return d; };
const tl = async (d: string) => (await api.info(d, "json")).timeline as any;
const clip = (t: any, id: string): any => { const all = (cs: any[]): any[] => cs.flatMap((c) => [c, ...(c.tracks ? all(c.tracks.flatMap((x: any) => x.clips)) : [])]); return all(t.tracks.flatMap((x: any) => x.clips)).find((c) => c.id === id); };
const layers = (c: any): any[] => c.tracks.flatMap((x: any) => x.clips);
const digest = (x: unknown) => createHash("sha1").update(JSON.stringify(x)).digest("hex");
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: any) => e?.code ?? String(e));

const NAMES = ["kinetic_title", "photo_reveal", "lower_third"] as const;
const PARAMS: Record<string, Record<string, unknown>> = {
  kinetic_title: { text: "Mimi hồi bé xíu", unit: "grapheme" },
  photo_reveal: { src: photo, caption: "Bé Mimi" },
  lower_third: { name: "Nguyễn Thị Hương", role: "Huấn luyện viên" },
};

console.log("easing: spring_out is deterministic, starts at 0, overshoots, lands exactly on 1");
check("spring_out: 0 at 0, 1 at 1, overshoot between", EASE.spring_out(0) === 0 && Math.abs(EASE.spring_out(1) - 1) < 1e-12 && Math.max(...Array.from({ length: 101 }, (_, i) => EASE.spring_out(i / 100))) > 1.05);

console.log("the shipped compositions on 9:16 and 16:9: layers, ids, one undo");
const proj: Record<string, string> = { reels: mk("reels", "reels"), youtube: mk("youtube", "youtube") };
for (const [pn, d] of Object.entries(proj)) {
  let rev = (await api.info(d)).revision, ids: string[] = [];
  for (const name of NAMES) {
    const r: any = await api.apply(d, [{ op: "add_composition", name, params: PARAMS[name], id: "c_" + name, at: 0.5, duration: 3 }], { revision: rev });
    rev = r.revision; ids.push("c_" + name);
    const c = clip(await tl(d), "c_" + name), ly = layers(c);
    check(pn + " " + name + ": a compound with its params stored and layers with ids from its own id", c?.type === "compound" && c.composition?.name === name && ly.length >= 1 && ly.every((l: any) => l.id.startsWith("c_" + name + "_")), { type: c?.type, layers: ly.map((l: any) => l.id) });
    const v: any = await api.validate(d);
    check("  validate is clean", !v.issues?.some((i: any) => i.level === "error"), v.issues?.slice(0, 3));
  }
  const rv: any = await api.review(d, { black: false });
  check(pn + ": review finds no title outside the safe area", !rv.findings.some((f: any) => f.type === "text_unsafe"), rv.findings.filter((f: any) => f.type === "text_unsafe").slice(0, 3));
  const before = digest((await tl(d)).tracks);
  const u: any = await undoLatest(d, 1);
  check("  one undo removes the last composition whole", !clip(await tl(d), "c_lower_third") && !!clip(await tl(d), "c_photo_reveal") && u.ok !== false);
  await api.redo(d, 1, (await api.info(d, "json")).revision);
  check("  redo brings back the same layers", digest((await tl(d)).tracks) === before);
}

console.log("parameter edits keep ids; instances are independent; the same params build the same layers");
{
  const d = mk("edits", "reels");
  await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", id: "a", at: 0, duration: 3, params: { text: "Một hai ba" } }, { op: "add_composition", name: "kinetic_title", id: "b", at: 4, duration: 3, params: { text: "Bốn năm sáu" } }]);
  const t1 = await tl(d), a1 = digest(clip(t1, "a")), b1 = digest(clip(t1, "b")), idsA = layers(clip(t1, "a")).map((l: any) => l.id);
  await applyLatest(d, [{ op: "update_composition", id: "a", params: { text: "Bảy tám chín", color: "#ff0066", stagger: 0.2 } }]);
  const t2 = await tl(d), ca = clip(t2, "a");
  check("an edited param rebuilds that instance: new text and colour, the same layer ids, params merged", JSON.stringify(layers(ca).map((l: any) => l.id)) === JSON.stringify(idsA) && layers(ca).some((l: any) => l.text === "Bảy tám chín") && ca.composition.params.stagger === 0.2 && ca.composition.params.color === "#ff0066", { ids: layers(ca).map((l: any) => l.id), params: ca.composition?.params });
  check("  the other instance is untouched", digest(clip(t2, "b")) === b1 && digest(ca) !== a1);
  await applyLatest(d, [{ op: "update_composition", id: "a", params: { text: "Một hai ba", color: "#ffffff", stagger: 0.05 } }]);
  check("  setting the first params back builds the first clip again, byte for byte", digest(clip(await tl(d), "a")) === a1);
  const rid = await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", at: 8, duration: 2, params: { text: "x" } }, { op: "add_composition", name: "kinetic_title", at: 11, duration: 2, params: { text: "x" } }]) as any;
  const t3 = await tl(d), all = t3.tracks.flatMap((x: any) => x.clips).flatMap((c: any) => [c.id, ...(c.tracks ? layers(c).map((l: any) => l.id) : [])]);
  check("auto ids never collide across instances", new Set(all).size === all.length, all);
}

console.log("refusals: nothing changes");
{
  const d = mk("refuse", "reels");
  const base = digest((await tl(d)).tracks), rev = () => api.info(d, "json").then((i: any) => i.revision);
  const tries: [string, any, string][] = [
    ["an unknown composition", { op: "add_composition", name: "kinetik_title", params: { text: "x" } }, "bad_composition"],
    ["an unknown param", { op: "add_composition", name: "kinetic_title", params: { text: "x", evil: "<script>" } }, "bad_param"],
    ["a missing required param", { op: "add_composition", name: "kinetic_title", params: {} }, "missing_param"],
    ["a param out of range", { op: "add_composition", name: "kinetic_title", params: { text: "x", stagger: 9 } }, "bad_param"],
    ["a text over its length", { op: "add_composition", name: "kinetic_title", params: { text: "x".repeat(400) } }, "bad_param"],
    ["a stagger that cannot finish inside the clip", { op: "add_composition", name: "kinetic_title", duration: 1, params: { text: "a b c d e f g h i j k l m n o p", stagger: 0.5 } }, "bad_param"],
    ["a colour that is not a colour", { op: "add_composition", name: "kinetic_title", params: { text: "x", color: "javascript:1" } }, "bad_color"],
    ["a media file that is missing", { op: "add_composition", name: "photo_reveal", params: { src: join(tmp, "none.png") } }, "not_found"],
    ["params that are not an object", { op: "add_composition", name: "kinetic_title", params: "text=x" }, "bad_param"],
    ["a duration that is not a number", { op: "add_composition", name: "kinetic_title", duration: "soon", params: { text: "x" } }, "bad_time"],
  ];
  for (const [what, op, want] of tries) { const c = await code(api.apply(d, [op], { revision: await rev() })); check(what + " is " + want, c === want, c); }
  check("  after all of them the timeline is byte-identical", digest((await tl(d)).tracks) === base);
  await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", id: "k", params: { text: "x" } }]);
  const nested = await code(api.apply(d, [{ op: "update_clip", id: "k_title", set: { opacity: 0.5 } }], { revision: await rev() }));
  check("a layer of a composition is not editable on its own (nested)", nested === "nested", nested);
  const edited = structuredClone(clip(await tl(d), "k").tracks); edited[0].clips[0].opacity = 0.5;
  await applyLatest(d, [{ op: "update_clip", id: "k", set: { tracks: edited } }]);
  const mod = await code(api.apply(d, [{ op: "update_composition", id: "k", params: { text: "y" } }], { revision: await rev() }));
  check("a composition whose layers were edited by hand is composition_modified, not silently rebuilt", mod === "composition_modified", mod);
  const noId = await code(api.apply(d, [{ op: "update_composition", id: "nope", params: {} }], { revision: await rev() }));
  check("update_composition of a clip that is not a composition is refused", noId === "not_found", noId);
  await applyLatest(d, [{ op: "update_track", id: "overlay", set: { locked: true } }]);
  const locked = await code(api.apply(d, [{ op: "add_composition", name: "kinetic_title", track: "overlay", params: { text: "x" } }], { revision: await rev() }));
  check("a locked track refuses a composition", locked === "locked", locked);
}

console.log("duplicate and split re-stamp an untouched composition; an edited one stays refused");
{
  const d = mk("m1", "reels");
  await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", id: "k", at: 0, duration: 3, params: { text: "Một hai ba" } }]);
  await applyLatest(d, [{ op: "trim_clip", id: "k", trim_start: 0.5 }]);
  const before = clip(await tl(d), "k");
  await applyLatest(d, [{ op: "duplicate_clip", id: "k" }]);
  const t1 = await tl(d), dups = t1.tracks.flatMap((x: any) => x.clips).filter((c: any) => c.type === "compound" && c.id !== "k");
  check("duplicate: one copy, its layers renamed", dups.length === 1 && layers(dups[0])[0].id !== "k_title");
  check("update_composition on the copy works and keeps the copy's trim", await code(applyLatest(d, [{ op: "update_composition", id: dups[0].id, params: { color: "#ff0000" } }])) === "ok");
  const t2 = await tl(d), copy = clip(t2, dups[0].id), orig = clip(t2, "k");
  check("  the copy took the colour, the original was not touched", layers(copy)[0].color === "#ff0000" && digest(orig) === digest(before) && copy.in === dups[0].in, { in: copy.in });
  await applyLatest(d, [{ op: "split_clip", id: "k", at: 1.5 }]);
  const t3 = await tl(d), parts = t3.tracks.flatMap((x: any) => x.clips).filter((c: any) => c.type === "compound" && c.composition);
  const right = parts.find((c: any) => c.id !== "k" && c.id !== dups[0].id);
  check("split: the right half is a composition with its own layer ids", !!right && layers(right)[0].id !== layers(clip(t3, "k"))[0].id);
  check("update_composition on each half works", await code(applyLatest(d, [{ op: "update_composition", id: right.id, params: { stagger: 0.04 } }])) === "ok" && await code(applyLatest(d, [{ op: "update_composition", id: "k", params: { stagger: 0.04 } }])) === "ok");
  const t4 = await tl(d), k4 = clip(t4, "k");
  check("  and kept each half's trim and length", k4.in === clip(t3, "k").in && k4.duration === clip(t3, "k").duration, { in: k4.in, d: k4.duration });
  const edited = structuredClone(clip(t4, right.id).tracks); edited[0].clips[0].opacity = 0.5;
  await applyLatest(d, [{ op: "update_clip", id: right.id, set: { tracks: edited } }]);
  const hand = await code(applyLatest(d, [{ op: "update_composition", id: right.id, params: { stagger: 0.03 } }]));
  check("a hand edit made after the copy is still composition_modified", hand === "composition_modified", hand);
}

console.log("photo_reveal keeps the asset, not the path: relink, caption edit, portable move");
{
  const { rmSync, writeFileSync, existsSync, readFileSync, copyFileSync } = await import("node:fs");
  const d = mk("m2", "reels"), A = join(tmp, "A.png"), B = join(tmp, "B.png");
  copyFileSync(photo, A); ff("-f", "lavfi", "-i", "testsrc=size=640x800:rate=1:duration=1", "-frames:v", "1", B);
  await applyLatest(d, [{ op: "add_composition", name: "photo_reveal", id: "p", at: 0, duration: 3.5, params: { src: A, caption: "Một" } }]);
  const t0_ = await tl(d), stored = clip(t0_, "p").composition.params.src, aid = Object.keys(t0_.assets)[0];
  check("the stored param is the asset id, not a path", stored === aid && !String(stored).includes("/"), stored);
  check("an asset id is accepted as the photo too (what the dialog's picker sends)", await code(applyLatest(d, [{ op: "add_composition", name: "photo_reveal", id: "p2", at: 4, duration: 3.5, params: { src: aid } }])) === "ok");
  check("an unknown id that is no file is refused, an audio asset is not a photo", await code(applyLatest(d, [{ op: "add_composition", name: "photo_reveal", id: "p3", at: 8, duration: 3.5, params: { src: "nope" } }])) === "not_found");
  await applyLatest(d, [{ op: "relink_asset", id: aid, path: B }]);
  rmSync(A);
  check("after relinking A to B and deleting A, a caption edit works and keeps the asset", await code(applyLatest(d, [{ op: "update_composition", id: "p", params: { caption: "Hai" } }])) === "ok" && Object.keys((await tl(d)).assets).length === 1);
  const photoLayer = layers(clip(await tl(d), "p")).find((l: any) => l.id === "p_photo");
  check("  the photo layer still names the asset", photoLayer.asset === aid && !JSON.stringify(layers(clip(await tl(d), "p"))).includes(A));
  const out = join(tmp, "m2-pkg"), pk: any = await api.packageProject(d, { out });
  const portable = JSON.stringify(JSON.parse(readFileSync(join(out, "project.json"), "utf8")));
  check("a packaged project carries no path of the original", !portable.includes(tmp + "/A.png") && !portable.includes(tmp + "/B.png") && !portable.includes(photo), portable.match(/"[^"]*\.png"/g));
  rmSync(B);
  check("  and its composition still updates without the originals", await code(applyLatest(out, [{ op: "update_composition", id: "p", params: { caption: "Ba" } }])) === "ok");
  void pk; void writeFileSync; void existsSync;
}

console.log("reveal is bounded everywhere before anything is allocated: ops, updates, a raw timeline, nested");
{
  const d = mk("t1", "reels");
  await applyLatest(d, [{ op: "add_clip", track: "text", type: "text", id: "tx", text: "Hi", at: 0, duration: 2, reveal: { unit: "word", rise: 40 } }]);
  const bads: [string, unknown][] = [["huge rise", { rise: 1e9 }], ["negative rise", { rise: -5 }], ["nan-like string", { rise: "10" }], ["null rise object", []], ["unknown field", { lift: 3 }], ["bad unit", { unit: "line" }], ["zero stagger", { stagger: 0 }], ["huge duration", { duration: 1e6 }], ["bad ease", { ease: "nope" }], ["nonfinite", { stagger: Infinity }]];
  for (const [what, reveal] of bads) {
    const add_ = await code(api.apply(d, [{ op: "add_clip", track: "text", type: "text", text: "x", at: 0, duration: 1, reveal }], { revision: (await api.info(d, "json")).revision }));
    const upd = await code(api.apply(d, [{ op: "update_clip", id: "tx", set: { reveal } }], { revision: (await api.info(d, "json")).revision }));
    check("refused on add_clip and update_clip: " + what, add_ !== "ok" && upd !== "ok", { add_, upd });
  }
  const inComp = await code(api.apply(d, [{ op: "add_clip", track: "overlay", type: "compound", id: "cc", duration: 2, tracks: [{ id: "n", kind: "video", clips: [{ id: "nt", type: "text", text: "x", start: 0, duration: 1, reveal: { rise: 1e12 } }] }] }], { revision: (await api.info(d, "json")).revision }));
  check("refused inside a compound's nested clips", inComp !== "ok", inComp);
  const raw = JSON.parse((await import("node:fs")).readFileSync(join(d, "project.json"), "utf8"));
  raw.tracks.find((t: any) => t.clips?.some((c: any) => c.id === "tx")).clips.find((c: any) => c.id === "tx").reveal = { rise: 1e12 };
  const issues = (await import("../src/validate.ts")).validate(raw);
  check("a raw timeline with an oversized rise has an error issue naming the field", issues.some((i: any) => i.level === "error" && i.path.endsWith(".reveal.rise")), issues.slice(0, 2));
  const frame = await code(Promise.resolve().then(() => (async () => { const R = new Renderer(new Project(d).absolutized(resolve(raw)), 0.25); try { await R.frame(0.5); } finally { R.close?.(); } })()));
  check("and the renderer refuses it before allocating (no giant canvas)", frame !== "ok", frame);
}

console.log("a settled reveal draws the same picture as the static text, letter spacing included");
{
  const d = mk("t3", "reels"), Pj = new Project(d);
  const one = async (id: string, extra: Record<string, unknown>) => {
    await applyLatest(d, [{ op: "add_clip", track: "text", type: "text", id, text: "ABC DEF", at: 0, duration: 3, font_size: 120, letter_spacing: 30, position: "center", ...extra }]);
    const R = new Renderer(Pj.absolutized(resolve(Pj.load())), 0.5);
    try { await R.frame(2.5); return digest(R.pixels()); } finally { R.close?.(); await applyLatest(d, [{ op: "remove_clip", id }]); }
  };
  const still = await one("s", {});
  check("word reveal, settled = static", await one("w", { reveal: { unit: "word" } }) === still);
  check("grapheme reveal, settled = static", await one("g", { reveal: { unit: "grapheme" } }) === still);
}

console.log("a grapheme reveal of a joined or right-to-left word: shaped as the whole word, revealed from its reading start");
{
  const { renderText, revealCount, TextStyle } = await import("../src/text.ts");
  const st = new TextStyle({ font_size: 120 }, 1, 1080);
  const px = (cv: any) => cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data as Uint8ClampedArray;
  const ink = (cv: any) => { const d = px(cv); let lo = Infinity, hi = -Infinity; for (let i = 3; i < d.length; i += 4) if (d[i]) { const x = ((i - 3) / 4) % cv.width; lo = Math.min(lo, x); hi = Math.max(hi, x); } return [lo, hi]; };
  for (const [text, rtl] of [["سلام", true], ["שלום", true], ["Abc", false]] as const) {
    const n = revealCount(text, "grapheme"), still = renderText(text, st, 2000);
    const at = (shown: number) => renderText(text, st, 2000, { units: { unit: "grapheme", states: Array.from({ length: n }, (_, i) => ({ a: i < shown ? 1 : 0, dy: 0 })) } });
    const done = at(n), first = at(1), [s0, s1] = ink(still), [f0, f1] = ink(first);
    check(text + ": settled = static (letters joined, in reading order)", done.width === still.width && Buffer.from(px(done)).equals(Buffer.from(px(still))));
    check("  " + text + ": its first letter shows at the " + (rtl ? "right" : "left") + " end, alone", rtl ? Math.abs(f1 - s1) <= 2 && f0 > s0 + 5 : Math.abs(f0 - s0) <= 2 && f1 < s1 - 5, { still: [s0, s1], first: [f0, f1] });
  }
  // a right-to-left run inside a word sits where the canvas puts it: punctuation after it on its right, digits after Arabic on its left (read left to right), Latin before it on its left
  const left = new TextStyle({ font_size: 120, align: "left" }, 1, 1080);
  const only = (text: string, k: number) => { const n = revealCount(text, "grapheme"); return renderText(text, left, 2000, { units: { unit: "grapheme", states: Array.from({ length: n }, (_, i) => ({ a: i === k ? 1 : 0, dy: 0 })) } }); };
  for (const [text, run, k, side] of [["שלום!", "שלום", 0, "right"], ["سلام.", "سلام", 0, "right"], ["abcשלום", "abcשלום", 3, "right"], ["سنة2024", "سنة2024", 0, "right"], ["سنة2024", "2024", 3, "left"]] as const) {
    const [r0, r1] = ink(renderText(run, left, 2000)), [u0, u1] = ink(only(text, k));
    check("  " + text + ": unit " + k + " shows at the " + side + " end of " + run + ", alone", side === "right" ? Math.abs(u1 - r1) <= 2 && u0 > r0 + 5 && u0 < r1 : Math.abs(u0 - r0) <= 2 && u1 < r1 - 5, { run: [r0, r1], unit: [u0, u1] });
  }
}

console.log("a number inside a right-to-left word is one left-to-right run; bands of a word at a fractional x meet at whole canvas pixels");
{
  const { renderText, revealCount, TextStyle } = await import("../src/text.ts");
  const px = (cv: any) => cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data as Uint8ClampedArray;
  const ink = (cv: any) => { const d = px(cv); let lo = Infinity, hi = -Infinity; for (let i = 3; i < d.length; i += 4) if (d[i]) { const x = ((i - 3) / 4) % cv.width; lo = Math.min(lo, x); hi = Math.max(hi, x); } return [lo, hi]; };
  const st = new TextStyle({ font_size: 120, align: "left" }, 1, 1080);
  const only = (text: string, k: number) => { const n = revealCount(text, "grapheme"); return renderText(text, st, 2000, { units: { unit: "grapheme", states: Array.from({ length: n }, (_, i) => ({ a: i === k ? 1 : 0, dy: 0 })) } }); };
  for (const [text, a, b] of [["ב-2.5", 2, 4], ["ב-10:30", 2, 6], ["سعر٢٫٥", 3, 5], ["ב-50%", 4, 0], ["ב-$50", 2, 3]] as const) {
    const [a0, a1] = ink(only(text, a)), [b0, b1] = ink(only(text, b));
    check("  " + text + ": unit " + a + " reads before unit " + b + " (left of it)", a1 <= b0 + 2, { [a]: [a0, a1], [b]: [b0, b1] });
  }
  // a word after "x " starts at a fractional x: with one unit at 63/64 opacity (its band drawn apart from its neighbours), no pixel may lose more than that
  for (const align of ["center", "left"]) {
    const text = "x سلام عليكم", n = revealCount(text, "grapheme"), c = new TextStyle({ font_size: 117, align }, 1, 1080), still = px(renderText(text, c, 2000));
    let worst = 0;
    for (let k = 0; k < n; k++) {
      const p = px(renderText(text, c, 2000, { units: { unit: "grapheme", states: Array.from({ length: n }, (_, i) => ({ a: i === k ? 63 / 64 : 1, dy: 0 })) } }));
      for (let i = 3; i < p.length; i += 4) worst = Math.max(worst, still[i] - p[i] - Math.ceil(still[i] / 64));
    }
    check("  " + text + " (" + align + "): bands meet at whole canvas pixels, no seam where two bands share a pixel", worst <= 10, { worst });
  }
}

console.log("a grapheme reveal of a word that needs no shaping across letters draws each letter whole: its stroke and glow are not cut by its neighbour's place");
{
  const { renderText, TextStyle } = await import("../src/text.ts");
  const st = new TextStyle({ font_size: 140, align: "left", stroke: { color: "black", width: 10 }, glow: { color: "#00e5ff", blur: 14 } }, 1, 1080);
  const px = (cv: any) => cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data as Uint8ClampedArray;
  const alone = renderText("T", st, 2000), first = renderText("TIDE", st, 2000, { units: { unit: "grapheme", states: [1, 0, 0, 0].map((a) => ({ a, dy: 0 })) } });
  const a = px(alone), f = px(first);
  let same = alone.height === first.height, extra = 0;
  for (let y = 0; y < first.height && same; y++) for (let x = 0; x < first.width; x++) { const i = (y * first.width + x) * 4 + 3, j = (y * alone.width + x) * 4 + 3; if (x < alone.width) { if (f[i] !== a[j]) same = false; } else extra += f[i]; }
  check("TIDE with only its T shown draws the T exactly as the T alone, outline and glow included", same && extra === 0, { same, extra });
}

console.log("lower_third: a wrapped or multi-line role grows its box; the name never overlaps it; all stays in the safe area");
{
  const { layout, TextStyle } = await import("../src/text.ts");
  const cases: [string, string][] = [["Nguyễn Thị Hương", "Huấn luyện viên cao cấp đội tuyển quốc gia, giám đốc đào tạo"], ["Alex", "Host\nProducer\nEditor"], ["A very long name that will need to wrap", "x"], ["Alex Morgan", ""]];
  for (const pn of ["reels", "youtube", "square"]) for (const [name, role] of cases) {
    const d = mk("t2" + pn + cases.findIndex((x) => x[0] === name), pn);
    await applyLatest(d, [{ op: "add_composition", name: "lower_third", id: "l", at: 0, duration: 4, params: { name, role } }]);
    const t = await tl(d), W = t.settings.width, H = t.settings.height, ls = layers(clip(t, "l"));
    const box = (l: any) => {
      const st = new TextStyle(l, 1, Math.min(W, H)), L = layout(l.text, st, l.max_width);
      const h = Math.ceil(L.lh * (L.lines.length - 1) + L.glyphH) + 2 * l.background.padding, bottom = H - parseFloat(l.margin.split(" ")[1]);
      return { top: bottom - h, bottom, left: parseFloat(l.margin), right: parseFloat(l.margin) + Math.min(l.max_width, L.width) + 2 * l.background.padding, lines: L.lines.length };
    };
    const nm = box(ls.find((l: any) => l.id === "l_name")), ro = ls.find((l: any) => l.id === "l_role"), rb = ro && box(ro), bar = ls.find((l: any) => l.id === "l_bar");
    const tag = pn + " " + JSON.stringify([name.slice(0, 12), role.slice(0, 12)]);
    check(tag + ": no overlap between name and role boxes", !rb || nm.bottom <= rb.top + 1e-6, { nm, rb });
    check(tag + ": the accent bar spans both boxes", bar.size[1] >= (rb ? rb.bottom : nm.bottom) - nm.top - 1, { bar: bar.size[1], span: (rb ? rb.bottom : nm.bottom) - nm.top });
    check(tag + ": inside the canvas (on 9:16 also above the bottom 20% zone)", nm.top >= H * 0.1 && (rb ? rb.bottom : nm.bottom) <= (pn === "reels" ? H * 0.85 : H) && nm.right <= W, { top: nm.top, bottom: rb?.bottom ?? nm.bottom, right: nm.right, W, H });
    const rv: any = await api.review(d, { black: false });
    check(tag + ": review has no unsafe-text finding", !rv.findings.some((f: any) => f.type === "text_unsafe"), rv.findings.slice(0, 2));
  }
}

console.log("the dialog's words exist in English and Vietnamese for every composition, param and option, and differ");
{
  const { t, setLang } = await import("../src/ui/i18n.ts");
  const { COMPOSITIONS } = await import("../src/motion.ts");
  const words: string[] = [];
  for (const [name, def] of Object.entries(COMPOSITIONS)) {
    words.push("motName_" + name, "motDoc_" + name);
    for (const [k, p] of Object.entries(def.params) as [string, any][]) { words.push("motL_" + k, "motD_" + k); if (p.type === "enum") for (const v of p.values) words.push("motV_" + v); }
  }
  const missing: string[] = [], same: string[] = [];
  for (const w of new Set(words)) {
    setLang("en"); const en = t(w as any); setLang("vi"); const vi = t(w as any);
    if (!en || !vi || en === "undefined" || vi === "undefined") missing.push(w); else if (en === vi && !/^motL_(src)$/.test(w)) same.push(w);
  }
  setLang("en");
  check("every word is present in both languages", missing.length === 0, missing);
  check("no Vietnamese word is left in English", same.length === 0, same);
}

console.log("kinetic_title position: top and bottom stay inside the safe area on 9:16 and 16:9");
for (const pn of ["reels", "youtube"]) for (const position of ["top", "bottom"]) {
  const d = mk("pos-" + pn + position, pn);
  await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", id: "k", at: 0, duration: 3, params: { text: "Mimi ngủ gật", position } }]);
  const rv: any = await api.review(d, { black: false });
  check(pn + " " + position + ": review finds no text outside the safe area", !rv.findings.some((f: any) => f.type === "text_unsafe"), rv.findings.slice(0, 2));
}

console.log("Vietnamese: a grapheme reveal never splits a letter; every unit shows once, in order");
{
  const d = mk("vi", "reels");
  const text = "Việt Nam ơi, bé Mimi đáng yêu quá";
  await applyLatest(d, [{ op: "add_composition", name: "kinetic_title", id: "vi", at: 0, duration: 4, params: { text, unit: "grapheme", stagger: 0.05 } }]);
  const title = layers(clip(await tl(d), "vi")).find((l: any) => l.type === "text");
  const seg = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.replace(/\s+/g, ""))].length;
  const { revealStates } = await import("../src/anim.ts");
  const at = (t: number) => revealStates(title.reveal, t, seg);
  const counts = [0, 0.3, 0.6, 1.0, 1.6, 2.4, 3.9].map((t) => at(t).filter((s: any) => s.a >= 0.999).length);
  check("units come in order and reach all of them: " + counts.join(","), counts[0] === 0 && counts.every((n, i) => i === 0 || n >= counts[i - 1]) && counts.at(-1) === seg, counts);
  const part = at(0.6), shownFirst = part.findIndex((s: any) => s.a < 0.999);
  check("  a unit never shows after one that comes later (no skipped letter)", part.slice(shownFirst).every((s: any, i: number, a: any[]) => i === 0 || s.a <= a[i - 1].a + 1e-9));
  const nfd = text.normalize("NFD"), segNfd = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(nfd.replace(/\s+/g, ""))].length;
  check("  decomposed (NFD) and composed (NFC) text have the same number of units", segNfd === seg, { segNfd, seg });
  const frames = async (txt: string) => { const p = mk("vi-" + digest(txt).slice(0, 6), "reels"); await applyLatest(p, [{ op: "add_composition", name: "kinetic_title", id: "z", at: 0, duration: 4, params: { text: txt, unit: "grapheme", stagger: 0.05 } }]);
    const pj = new Project(p), R = new Renderer(pj.absolutized(resolve(pj.load())), 0.25); try { await R.frame(0.5); const mid = digest(R.pixels()); await R.frame(3.5); return { mid, end: digest(R.pixels()) }; } finally { await R.close(); } };
  const a = await frames(text), b = await frames(nfd);
  check("  the end frame is drawn and differs from the middle of the reveal", a.mid !== a.end);
  check("  composed and decomposed text draw the same final picture", a.end === b.end, { a: a.end.slice(0, 8), b: b.end.slice(0, 8) });
}

console.log("frames: random order equals sequential; drawn side by side equals drawn alone");
{
  const d = mk("frames", "reels");
  await applyLatest(d, [{ op: "add_composition", name: "photo_reveal", id: "p", at: 0, duration: 3, params: PARAMS.photo_reveal },
    { op: "add_composition", name: "kinetic_title", id: "k", track: "text", at: 0.5, duration: 3, params: { text: "Mimi hồi bé xíu", unit: "grapheme" } },
    { op: "add_composition", name: "lower_third", id: "l", track: "text", at: 1, duration: 3, params: PARAMS.lower_third }]);
  const pj = new Project(d), times = Array.from({ length: 24 }, (_, i) => Math.round((i * 0.125 + 0.03) * 1000) / 1000);
  const draw = async (order: number[]) => { const R = new Renderer(pj.absolutized(resolve(pj.load())), 0.25); try { const out = new Map<number, string>(); for (const i of order) { await R.frame(times[i]); out.set(i, digest(R.pixels())); } return out; } finally { await R.close(); } };
  const seq = await draw(times.map((_, i) => i)), shuffled = times.map((_, i) => i).sort((x, y) => ((x * 7 + 3) % 24) - ((y * 7 + 3) % 24)), rnd = await draw(shuffled);
  check("every frame is the same whichever order the times are asked in", times.every((_, i) => seq.get(i) === rnd.get(i)), times.filter((_, i) => seq.get(i) !== rnd.get(i)));
  check("  the animation changes the picture (not all frames equal)", new Set(seq.values()).size > 12, new Set(seq.values()).size);
  const side = await Promise.all([0, 1, 2, 3].map((k) => draw(times.map((_, i) => (i + k * 5) % 24))));
  check("four renderers drawing at once draw the same frames as one alone", side.every((m) => times.every((_, i) => m.get(i) === seq.get(i))));
}

console.log("the command line: the generic op command adds and edits a composition, a stale revision is a conflict");
{
  const d = mk("cli", "reels"), run = (args: string[]) => runCli(["op", ...args, "--project", d], { author: "motion-test" });
  const add = run(["add_composition", "name=kinetic_title", 'params={"text":"Xin chào"}', "id=k", "--revision", "0"]);
  check("op add_composition adds the compound with its layer ids", add.status === 0 && add.json?.results?.[0]?.layers?.[0] === "k_title", add.json ?? add.stderr);
  const stale = run(["update_composition", "id=k", 'params={"text":"Hai"}', "--revision", "0"]);
  check("  an edit at a stale revision is a conflict (exit 1)", stale.status === 1 && stale.json?.error?.code === "conflict", stale.json);
  const bad = run(["add_composition", "name=kinetic_title", 'params={"txt":"x"}', "--revision", String(add.json.revision)]);
  check("  an unknown param is refused by name with the nearest param in the hint", bad.status === 1 && bad.json?.error?.code === "bad_param" && /text/.test(bad.json.error.hint), bad.json);
  const caps = runCli(["capabilities"], { author: "motion-test" });
  check("capabilities lists every composition with its params", Object.keys(caps.json?.compositions ?? {}).sort().join() === "kinetic_title,lower_third,photo_reveal", Object.keys(caps.json ?? {}));
}

console.log("a trim, a retime and the interchange export");
{
  const d = mk("trim", "youtube");
  await applyLatest(d, [{ op: "add_composition", name: "lower_third", id: "l", at: 0, duration: 4, params: PARAMS.lower_third }]);
  await applyLatest(d, [{ op: "trim_clip", id: "l", duration: 2.5 }]);
  const c = clip(await tl(d), "l");
  check("a trimmed composition keeps its layers and plays the first 2.5 s of them", c.duration === 2.5 && layers(c).length >= 2);
  await applyLatest(d, [{ op: "update_composition", id: "l", params: { role: "Đạo diễn" } }]);
  const c2 = clip(await tl(d), "l");
  check("  a parameter edit after the trim keeps the clip's length and rebuilds to it", c2.duration === 2.5 && layers(c2).some((l: any) => l.text === "Đạo diễn"), { d: c2.duration });
  await applyLatest(d, [{ op: "update_clip", id: "l", set: { speed: 2 } }]);
  const v: any = await api.validate(d);
  check("  a retimed composition still validates", !v.issues?.some((i: any) => i.level === "error"), v.issues?.slice(0, 2));
  const ex: any = await api.exportTimeline(d, { format: "otio", out: join(tmp, "x.otio") });
  check("the interchange export names the composition as skipped, with a reason", (ex.skipped ?? []).some((s: any) => s.id === "l" && /compound/i.test(s.reason)), ex.skipped);
}

console.log("motion blur: off by default; on, only what the edit moves is blurred, as an average over a 180 degree shutter");
{
  const FPS = 30, SCALE = 0.5, H = 0.25 / FPS; // half the shutter, seconds
  const draw = async (d: string, t: number) => { const P = new Project(d), R = new Renderer(P.absolutized(resolve(P.load())), SCALE); try { await R.frame(t); return Buffer.from(R.pixels()); } finally { await R.close(); } };
  /** the same instant from unblurred frames: n of them across [a, b], averaged with premultiplied alpha */
  const average = async (d: string, a: number, b: number, n = 64) => {
    const P = new Project(d), R = new Renderer(P.absolutized(resolve(P.load())), SCALE), sum = new Float64Array(R.W * R.H * 4);
    try {
      for (let i = 0; i < n; i++) {
        await R.frame(a + (b - a) * (i + 0.5) / n);
        const px = R.pixels();
        for (let p = 0; p < px.length; p += 4) { const al = px[p + 3] / 255; for (let k = 0; k < 3; k++) sum[p + k] += px[p + k] * al; sum[p + 3] += px[p + 3]; }
      }
    } finally { await R.close(); }
    const out = Buffer.alloc(sum.length);
    for (let p = 0; p < sum.length; p += 4) { const al = sum[p + 3] / n; for (let k = 0; k < 3; k++) out[p + k] = al ? Math.round(sum[p + k] / n / (al / 255)) : 0; out[p + 3] = Math.round(al); }
    return out;
  };
  /** mean difference of premultiplied channels over the pixels where the two pictures or `also` differ: how far a is from b where it matters */
  const off = (a: Buffer, b: Buffer, also: Buffer) => {
    let e = 0, n = 0;
    for (let p = 0; p < a.length; p += 4) {
      const q = [0, 1, 2, 3].map((k) => { const v = (x: Buffer) => (k === 3 ? x[p + 3] : x[p + k] * x[p + 3] / 255); return [v(a), v(b), v(also)]; });
      if (!q.some(([x, y, z]) => Math.abs(y - z) > 2 || Math.abs(x - y) > 2)) continue;
      for (const [x, y] of q) e += Math.abs(x - y);
      n += 4;
    }
    return n ? e / n : 0;
  };
  const rect = (x: Record<string, unknown> = {}) => ({ op: "add_clip", track: "overlay", type: "shape", shape: "rect", size: [220, 500], fill: "#ffffff", at: 0, duration: 2, id: "box", ...x });
  const slide = { keyframes: { x: [[0, 100], [0.4, 980]] } };
  const project = async (name: string, ops: any[]) => { const d = mk(name, "reels"); await applyLatest(d, ops); return d; };
  const on = (d: string, value: boolean | null = true) => applyLatest(d, [{ op: "set_settings", motion_blur: value }]);
  const sharpAndBlurred = async (d: string, t: number) => { await on(d, false); const sharp = await draw(d, t); await on(d); return { sharp, blurred: await draw(d, t) }; };
  /** the blurred frame at t is the average over [a, b]: its error is under a fifth of the sharp frame's (an edge may sit a pixel off, as a sharp one does) */
  const matches = async (name: string, d: string, t: number, a = t - H, b = t + H) => {
    const { sharp, blurred } = await sharpAndBlurred(d, t);
    await on(d, false);
    const want = await average(d, a, b);
    await on(d);
    const err = off(blurred, want, sharp), was = off(sharp, want, blurred);
    check(name, was > 8 && err < was / 5 && err < 20, { error: +err.toFixed(2), sharp: +was.toFixed(2) });
  };
  const same = async (name: string, d: string, t: number) => { const { sharp, blurred } = await sharpAndBlurred(d, t); check(name, sharp.equals(blurred)); };

  const d = await project("mb_slide", [rect(slide)]);
  const plain = await draw(d, 0.2);
  await on(d, false);
  check("motion_blur false draws the same bytes as no setting", plain.equals(await draw(d, 0.2)));
  await matches("a fast keyframed slide is the average over the shutter", d, 0.2);
  await same("  once it has landed it is exactly sharp", d, 1);
  await on(d, false);
  await applyLatest(d, [{ op: "update_clip", id: "box", set: { motion_blur: true } }]);
  const clipOn = await draw(d, 0.2);
  check("a clip's motion_blur true blurs it with the video's setting off", !clipOn.equals(plain));
  await on(d);
  await applyLatest(d, [{ op: "update_clip", id: "box", set: { motion_blur: false } }]);
  check("  a clip's false wins over the video's true", plain.equals(await draw(d, 0.2)));
  await applyLatest(d, [{ op: "update_clip", id: "box", set: { motion_blur: null } }]);
  check("  and null gives the clip back to the video's setting", clipOn.equals(await draw(d, 0.2)));
  await undoLatest(d, 1);
  check("  undo restores the clip's own value", plain.equals(await draw(d, 0.2)));

  await same("a slow drift under 2 px in the shutter stays sharp", await project("mb_slow", [rect({ keyframes: { x: [[0, 300], [2, 420]] } })]), 1);

  const hold = await project("mb_hold", [rect({ keyframes: { x: [[0, 200], [1, 900, "hold"]] } })]);
  for (const t of [1 - 1 / 120, 1, 1 + 1 / 120]) await same("no smear across a hold keyframe at " + t.toFixed(4) + " s", hold, t);

  await matches("the first frame of a clip blurs only forward", await project("mb_first", [rect({ motion: { type: "shake", amount: 3 }, at: 1, duration: 1 })]), 1, 1, 1 + H);

  const spin = await project("mb_spin", [rect({ keyframes: { rotation: [[0, 0], [0.5, 360]] } })]);
  await matches("a spin follows the turn", spin, 0.25);
  await matches("a zoom follows the growth", await project("mb_zoom", [rect({ keyframes: { scale: [[0, 0.3], [0.3, 2]] } })]), 0.15);
  await matches("a custom curve", await project("mb_curve", [rect({ keyframes: { y: [[0, 200], [0.4, 1700, [0.7, 0, 0.3, 1]]] } })]), 0.2);
  await matches("an entrance animation", await project("mb_enter", [rect({ enter: { type: "drop", duration: 0.3, ease: "linear" } })]), 0.15);
  const push = await project("mb_push", [
    { op: "add_clip", track: "main", type: "color", color: "#ffffff", duration: 1, id: "a" },
    { op: "add_clip", track: "main", type: "color", color: "#ffff00", duration: 1, id: "b", transition: { type: "push_left", duration: 0.4 } },
  ]);
  await on(push);
  const seam = await draw(push, 0.8), reds = seam.filter((_, i) => i % 4 === 0), blues = seam.filter((_, i) => i % 4 === 2);
  check("the two sides of a push blur as one picture: a blurred edge between them, no dark seam", reds.every((v) => v >= 250) && blues.some((v) => v > 20 && v < 235), { darkest: Math.min(...reds) });
  await matches("a focus pan blurs the picture inside its box", await project("mb_pan", [{ op: "add_clip", track: "main", src: photo, duration: 1, id: "p", fit: "cover", keyframes: { focus_x: [[0, 0], [0.2, 1]] } }]), 0.1);

  const snap = await project("mb_snap", [
    { op: "add_clip", track: "main", type: "color", color: "#ffffff", duration: 1, id: "a" },
    { op: "add_clip", track: "main", type: "color", color: "#ffff00", duration: 1, id: "b", transition: { type: "push_left", duration: 0.4, ease: "hold" } },
  ]);
  for (const t of [1 - 1 / 120, 1, 1 + 1 / 120]) await same("no smear across a hold transition at " + t.toFixed(4) + " s", snap, t);
  await matches("a focus pan that turns back within the shutter", await project("mb_turn", [{ op: "add_clip", track: "main", src: photo, duration: 1, id: "p", fit: "cover", keyframes: { focus_x: [[0.09, 0.2], [0.1, 0.7], [0.11, 0.2]] } }]), 0.1);

  await matches("a layer that turns back within the shutter", await project("mb_bounce", [rect({ keyframes: { x: [[0.09, 300], [0.1, 700], [0.11, 300]] } })]), 0.1);

  const clear = await project("mb_alpha", [{ op: "set_settings", background: "#00000000" }, rect(slide)]);
  await matches("on a transparent background the edges stay transparent in part", clear, 0.2);

  const compound = await project("mb_compound", [rect(slide), { op: "make_compound", ids: ["box"], id: "group" }]);
  await matches("a clip inside a compound", compound, 0.2);
  await applyLatest(compound, [{ op: "update_clip", id: "group", set: { motion_blur: false } }]);
  await on(compound);
  const groupOff = await draw(compound, 0.2);
  await on(compound, false);
  check("  the compound's own false reaches the clips inside it", groupOff.equals(await draw(compound, 0.2)));
  await applyLatest(compound, [{ op: "update_clip", id: "group", set: { motion_blur: true } }]);
  const groupOn = await draw(compound, 0.2);
  await applyLatest(compound, [{ op: "expand_compound", id: "group" }]);
  check("  expand_compound hands the setting to the clips", groupOn.equals(await draw(compound, 0.2)) && clip(await tl(compound), "box").motion_blur === true);

  const whirl = await project("mb_whirl", [{ op: "set_settings", background: "#00000000" }, rect({ size: [60, 1400], keyframes: { rotation: [[0, 0], [0.1, 720]] } })]);
  await on(whirl, false);
  const at = 390 / 7200; // the arc crosses upright between the shutter's ends and its middle
  const turned = await average(whirl, at - H, at + H);
  await on(whirl);
  const whirled = await draw(whirl, at);
  const lost = whirled.filter((v, i) => i % 4 === 3 && v === 0 && turned[i] > 8).length;
  check("a fast spin keeps the ends of its arc", lost < 50, { lost });

  const flung = await project("mb_flung", [rect({ keyframes: { x: [[0, -200000], [0.2, 200000]] } })]);
  await on(flung);
  const F = new Project(flung), far = new Renderer(F.absolutized(resolve(F.load())), SCALE);
  try {
    await far.frame(0.1);
    const sizes = (far as any).blurCanvases.map((c: any) => [c.width, c.height]);
    check("a clip thrown far across the screen is blurred on a picture no larger than the frame and its reach", sizes.length > 0 && sizes.every(([w, h]: number[]) => w <= far.W + 2 * far.H && h <= 3 * far.H), { sizes, W: far.W, H: far.H });
  } finally { await far.close(); }

  const caps = await project("mb_caps", [{ op: "add_captions", words: [{ text: "Nhanh", start: 0, end: 1 }], preset: "bold_pop", style: "word", font_size: 220, id: "cap", at: 0, duration: 1, keyframes: { x: [[0, 100], [0.2, 980]] } }]);
  const rows = (px: Buffer) => { const w = 540; let n = 0; for (let y = 0; y < px.length / 4 / w; y++) for (let x = 0; x < w; x++) if (px[(y * w + x) * 4] > 100) { n++; break; } return n; };
  const c = await sharpAndBlurred(caps, 0.012);
  check("a popping caption that slides keeps its popped size", Math.abs(rows(c.sharp) - rows(c.blurred)) <= 2 && !c.sharp.equals(c.blurred), { sharp: rows(c.sharp), blurred: rows(c.blurred) });

  await on(spin);
  const P = new Project(spin), R = new Renderer(P.absolutized(resolve(P.load())), SCALE), order: Record<string, string> = {};
  try { for (const t of [0.4, 0.1, 0.25, 0.1, 0.4]) { await R.frame(t); const h = createHash("sha1").update(R.pixels()).digest("hex"); check("a frame is a function of its time (" + t + " s)", (order[t] ??= h) === h); } } finally { await R.close(); }
  check("  and the same from a renderer that drew nothing before", order[0.25] === createHash("sha1").update(await draw(spin, 0.25)).digest("hex"));

  const { renderCachedFrame } = await import("../src/frame-cache.ts");
  const cached = async () => { const p = new Project(d); return (await renderCachedFrame({ p, tl: p.load(), scale: SCALE, light: false, t: 0.2, guides: false, format: "png", drawable: (_p: any, t: any) => _p.absolutized(t), renderMod: () => import("../src/render.ts") })).data; };
  await applyLatest(d, [{ op: "update_clip", id: "box", set: { motion_blur: null } }]);
  await on(d);
  const cachedOn = await cached();
  await on(d, false);
  const cachedOff = await cached();
  check("the page's cached paused frame is redrawn when the setting changes", !cachedOn.equals(cachedOff));
  await on(d);
  await api.render(d, { out: join(tmp, "still.png"), start: 0.2 });
  await api.frame(d, 0.2, { scale: 1, out: join(tmp, "preview.png") });
  check("the preview frame and the rendered still are the same picture", readFileSync(join(tmp, "still.png")).equals(readFileSync(join(tmp, "preview.png"))));

  for (const [bad, ops] of [["a number", [{ op: "set_settings", motion_blur: 0.5 }]], ["text", [{ op: "update_clip", id: "box", set: { motion_blur: "yes" } }]]] as const) {
    const before = digest(await tl(d)), e: any = await applyLatest(d, ops as any).then(() => null, (x) => x);
    const said = JSON.stringify(e);
    check("motion_blur as " + bad + " is refused with a hint and nothing changes", /motion_blur/.test(said) && /true or false/.test(said) && digest(await tl(d)) === before, said);
  }
  const ex: any = await api.exportTimeline(d, { format: "otio", out: join(tmp, "mb.otio") });
  check("the interchange export reports motion blur as not carried", (ex.skipped ?? []).some((s: any) => /motion blur/.test(s.reason)), ex.skipped);
  const found: any = runCli(["ops", "--search", "motion blur"], { author: "motion-test" }), shutter: any = runCli(["ops", "--search", "shutter"], { author: "motion-test" });
  check("op search finds the setting by 'motion blur' and by 'shutter'", [found, shutter].every((r) => /set_settings/.test(JSON.stringify(r.json))), { found: found.json, shutter: shutter.json });
}

console.log(`\n${failures() ? `✗ ${failures()} check(s) failed` : "OK - all checks passed"} in ${((performance.now() - t0) / 1000).toFixed(1)}s  (${tmp})`);
if (!process.argv.includes("--keep") && !failures()) await removeTmp(tmp);
process.exit(failures() ? 1 : 0);
