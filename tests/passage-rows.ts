// The passages of a recording over real sound and a real index: read_speech (CLI and MCP) and op add_passages. Part of moments.ts, whose talking files
// these rows read: sentence i is a tone in [0.8+3.8i, 3.8+3.8i] with words timed 0.25 s late.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyLatest, check, ff, MCP_TS, runCli } from "./harness.ts";
import { passagesOf } from "../src/passages.ts";
import { DEV, HELD } from "./passage-cases.ts";
import { score, SEED } from "./passage-score.ts";

const api = await import("./author-api.ts");
const { transcriptFile } = await import("../src/catalog.ts");

export async function passageRows(o: { Q: string; EN: string[]; VI: string[]; say: (file: string, texts: string[], shift?: number) => void; quietAt: (t: number) => boolean }) {
  const { Q, EN, VI, say, quietAt } = o;
  console.log("passages: the labelled lines");
  // rough-score's kind of measure: see passage-score.ts for what counts
  const dev = score(DEV, false, SEED);
  check("the development lines, true word times: no passage loses a word or brings one in", dev.picks === 44 && dev.any === 0, dev);
  // The held-out lines were first run after the rule was committed (34a65dc), with true word times: 70 picks, one lost a word and one brought it in (the
  // same word: a one-word sentence whose only pause went to the break before it), none where the line has a pause at that edge. That was fixed (the row
  // above), so the figures below are no longer of lines the rule had not seen. Stress case (rough): 6 of 70 lose a word at a pause of the line, all said
  // unmeasured.
  const held = score(HELD, false, SEED), worst = score(HELD, true, SEED);
  check("the held-out lines, true word times: no passage loses a word or brings one in", held.picks === 70 && held.any === 0, held);
  check("  with every word before a pause timed after it, a loss at a pause of the line is always said", worst.lost_at_pause === 6
    && worst.faults.filter((f) => f.kind === "lost" && f.pause).every((f) => f.flagged), worst);

  // a sentence of one word with no pause before it and one after: the pause is the break after it, not the one before
  const tone = (at: number) => [[0.5, 2.5], [3.8, 5.3]].some(([a, b]) => at >= a && at < b) ? -18 : -80;
  const said = [["That", 0.5, 1], ["is", 1, 1.5], ["all.", 1.5, 2], ["Really.", 2, 2.5], ["Then", 3.8, 4.3], ["we", 4.3, 4.8], ["stop.", 4.8, 5.3]].map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
  const short = passagesOf({ words: said, env: Array.from({ length: 93 }, (_, i) => tone((i + 0.5) / 16)), duration: 5.8 }).passages, one = short[1];
  check("a one-word sentence before a pause keeps its word, and the edge with no pause says so", short.map((x) => x.text).join("|") === "That is all.|Really.|Then we stop."
    && one.start.t <= 2.03 && one.end.t >= 2.47 && !one.start.measured && one.end.measured && short[0].end.t <= 2.03, short);

  // a sound that stops loud 3.7 s before its picture: the level list ends there, and the time past it has no sound
  const cutOff = passagesOf({ words: said, env: Array.from({ length: 85 }, (_, i) => tone((i + 0.5) / 16)), duration: 9 }).passages.at(-1)!;
  check("a sound that stops before its picture: the last passage ends just after it, in measured silence", cutOff.end.measured && cutOff.end.t >= 5.3 && cutOff.end.t <= 5.65, cutOff);

  // two hours with no punctuation and every pause alike: each part is divided near its middle, never a word or two at a time (which also ran out of
  // stack under Node)
  const beat = Array.from({ length: 7200 * 16 }, (_, i) => (i % 16 < 12 ? -18 : -80));
  const long = Array.from({ length: 7200 * 2 }, (_, i) => { const at = Math.floor(i / 2) + (i % 2) * 0.375; return { text: "w" + i, start: at, end: at + 0.375 }; });
  const t0 = performance.now(), parts = passagesOf({ words: long, env: beat, duration: 7200 }).passages, ms = performance.now() - t0;
  const lengths = parts.map((x) => x.end.t - x.start.t), words = parts.reduce((n, x) => n + x.to - x.from + 1, 0);
  check("2 h of unpunctuated words with equal pauses: passages of 5 to 20 s that hold every word once, in " + ms.toFixed(0) + " ms", words === long.length
    && lengths.every((l) => l >= 5 && l <= 20.01) && ms < 5000, { passages: parts.length, shortest: Math.min(...lengths), longest: Math.max(...lengths), words });

  console.log("passages: read_speech");
  const read = (x: Record<string, unknown> = {}) => api.speech(Q, x) as any;
  const code = (f: () => unknown) => { try { f(); return "no error"; } catch (e: any) { return e.code; } };
  const onDisk = () => readFileSync(join(Q, "project.json"), "utf8");
  const before = onDisk(), en = read({ asset: "en" });
  check("one passage per sentence, numbered from 1, with its text and the token a pick must give", en.passages_total === 6 && en.next === null && /^[0-9a-f]{16}$/.test(en.transcript)
    && en.passages.every((x: any, i: number) => x.n === i + 1 && x.text === EN[i] && Math.abs(x.end - x.start - x.seconds) < 2e-3), en);
  check("  every edge lies in measured quiet although every word time is 0.25 s late, and none is called unmeasured", en.passages.every((x: any) => quietAt(x.start) && quietAt(x.end) && !x.unmeasured), en.passages);
  check("  reading changes nothing", onDisk() === before);
  const pages = [read({ asset: "en", limit: 4 })];
  pages.push(read({ asset: "en", limit: 4, from: pages[0].next }));
  check("a page at a time: next is passed back as from, and the pages are the whole list under one token", pages[0].next === 5 && pages[1].next === null
    && JSON.stringify(pages.flatMap((x) => x.passages)) === JSON.stringify(en.passages) && pages.every((x) => x.transcript === en.transcript), pages);
  const ns = (x: any) => x.passages.map((y: any) => y.n);
  const found = read({ asset: "en", query: "grows FASTER" });
  check("a query keeps the passages a phrase lies in, whatever its case", found.found === 1 && JSON.stringify(ns(found)) === "[2]" && found.passages_total === 6, found);
  check("  a phrase that runs from one sentence into the next names both", JSON.stringify(ns(read({ asset: "en", query: "shade. A hormone" }))) === "[2,3]");
  check("  only whole words match, and nothing found is an empty list", read({ asset: "en", query: "grow" }).found === 1 && read({ asset: "en", query: "gro" }).found === 0);
  check("  typed without accents it finds accented Vietnamese; typed with accents only those accents", JSON.stringify(ns(read({ asset: "vi", query: "nuoc nong" }))) === "[3]"
    && JSON.stringify(ns(read({ asset: "vi", query: "nước nóng" }))) === "[3]" && read({ asset: "vi", query: "nứoc nóng" }).found === 0 && JSON.stringify(ns(read({ asset: "vi", query: "dam" }))) === "[2]");
  check("  unpunctuated Vietnamese is divided at its measured pauses", read({ asset: "vi" }).passages.map((x: any) => x.text).join("|") === VI.join("|"));
  const loud = read({ asset: "loud" });
  check("noise as loud as the speech: the read says no pause is measurable and marks the edges", loud.warnings?.[0]?.code === "no_pause_measurable"
    && loud.passages.slice(1, -1).every((x: any) => x.unmeasured?.join() === "start,end"), loud);
  check("refusals: no asset named among several, not indexed, silent file, bad page", [{}, { asset: "new" }, { asset: "mute" }, { asset: "zz" }, { asset: "en", limit: 0 }, { asset: "en", limit: 201 }, { asset: "en", from: 0 }, { asset: "en", query: " . " }]
    .map((x) => code(() => read(x))).join() === "ambiguous_asset,not_indexed,no_speech,not_found,bad_value,bad_value,bad_value,bad_value");

  console.log("passages: add_passages");
  const picks = [{ first: 4, title: "Kết luận", reason: "nói thẳng ý chính" }, { first: 1, last: 2 }, { first: 6, reason: "lời kết" }];
  const op = { op: "add_passages", asset: "en", transcript: en.transcript, picks };
  const clips = () => JSON.parse(onDisk()).tracks.find((t: any) => t.id === "main").clips as any[];
  const dry = await applyLatest(Q, [op], { dryRun: true }) as any;
  check("a dry run shows the clips, their text and lengths and saves nothing", onDisk() === before && dry.results[0].clips.length === 3 && dry.results[0].clips[1].text === EN[0] + " " + EN[1]
    && Math.abs(dry.results[0].total_seconds - dry.results[0].clips.reduce((n: number, c: any) => n + c.duration, 0)) < 2e-3 && !dry.results[0].warnings, dry.results);
  const done = await applyLatest(Q, [op]) as any, placed = clips();
  check("picks are placed back to back in the order given, one clip each, cut in quiet", placed.length === 3 && placed.every((c, i) => i === 0 || Math.abs(c.start - placed[i - 1].start - placed[i - 1].duration) < 2e-3)
    && placed.every((c) => quietAt(c.in) && quietAt(c.in + c.duration)) && placed[0].in > placed[1].in && placed[2].in > placed[0].in
    && Math.abs(placed[1].in - en.passages[0].start) < 2e-3 && Math.abs(placed[1].in + placed[1].duration - en.passages[1].end) < 2e-3, placed);
  check("  title and reason are read back from the clip's name and note", placed[0].name === "Kết luận" && placed[0].note === "nói thẳng ý chính" && placed[1].name === undefined && placed[2].note === "lời kết", placed);
  await applyLatest(Q, [{ op: "split_clip", id: done.results[0].clips[0].id, at: 1 }]);
  check("  both halves of a split keep them", clips().slice(0, 2).every((c) => c.name === "Kết luận" && c.note === "nói thẳng ý chính"), clips());
  const rev = () => JSON.parse(onDisk()).revision as number;
  await api.undo(Q, 1, rev()); // the split
  await api.undo(Q, 1, rev()); // the picks
  check("  one undo takes all the picks off", clips().length === 0, clips());
  const vi = read({ asset: "loud" });
  const warned = await applyLatest(Q, [{ op: "add_passages", asset: "loud", transcript: vi.transcript, picks: [{ first: 2 }] }], { dryRun: true }) as any;
  check("  a pick with no pause beside it says so for each edge, with its number", warned.results[0].warnings.map((w: any) => w.pick + ":" + w.code).join() === "1:start_unmeasured,1:end_unmeasured", warned.results);

  const refusal = async (x: Record<string, unknown>) => { try { await applyLatest(Q, [{ ...op, ...x }]); return "no error"; } catch (e: any) { return e.code; } };
  const kept = onDisk();
  const bad: unknown[] = [undefined, [], [{ first: 0 }], [{ first: 7 }], [{ first: 3, last: 2 }], [{ first: 1.5 }], [{ first: 1, last: 7 }], [{ first: 1, text: "x" }], [{ first: 1, title: " " }], [{ first: 1, reason: 3 }], ["1"],
    [{ first: 2 }, { first: 2 }], [{ first: 1, last: 3 }, { first: 5 }, { first: 3, last: 4 }]];
  const codes: string[] = [];
  for (const picks of bad) codes.push(await refusal({ picks }));
  check("bad, empty, repeated and overlapping picks are refused whole", codes.every((c) => c === "bad_value") && onDisk() === kept, codes);
  const stale = [await refusal({ transcript: "0000000000000000" }), await refusal({ transcript: undefined }), await refusal({ asset: "vi" })];
  say("en.mp4", EN, 0.2); // the engine heard the file again and timed it otherwise
  stale.push(await refusal({}));
  say("en.mp4", EN);
  check("another transcript or another file is refused as stale, not guessed", stale.every((c) => c === "stale_transcript") && onDisk() === kept, stale);
  check("  the same words saved again are the same transcript", read({ asset: "en" }).transcript === en.transcript);

  console.log("passages: a sound file");
  const A = join(Q, "..", "passages-audio");
  api.create(A, { width: 320, height: 180, fps: 12 });
  ff("-i", join(Q, "..", "shorts", "media", "en.mp4"), "-vn", "-ac", "1", join(A, "media", "talk.wav"));
  await applyLatest(A, [{ op: "import_media", path: join(A, "media", "talk.wav"), id: "talk" }]);
  await api.moments.index(A);
  writeFileSync(transcriptFile(A, join(A, "media", "talk.wav")), readFileSync(transcriptFile(Q, join(Q, "media", "en.mp4"))));
  const heard = api.speech(A) as any;
  await applyLatest(A, [{ op: "add_passages", transcript: heard.transcript, picks: [{ first: 3 }, { first: 1 }] }]);
  await applyLatest(A, [{ op: "add_passages", transcript: heard.transcript, picks: [{ first: 5 }] }]);
  const tracks = JSON.parse(readFileSync(join(A, "project.json"), "utf8")).tracks as any[], laid = tracks.find((t) => t.id === "voice").clips as any[];
  check("a sound file's passages go on the voice track one after another, a later call after the earlier", laid.length === 3 && tracks.find((t) => t.id === "main").clips.length === 0
    && laid.every((c, i) => i === 0 || Math.abs(c.start - laid[i - 1].start - laid[i - 1].duration) < 2e-3), laid);

  console.log("passages: a sound that ends before its picture");
  // the same speech as en.mp4, whose last 0.8 s are recorded silence, with no samples at all from 22.8 s to the picture's end at 23.6
  const E = join(Q, "..", "passages-short-sound"), ends = join(E, "media", "ends.mov");
  api.create(E, { width: 320, height: 180, fps: 12 });
  ff("-i", join(Q, "..", "shorts", "media", "en.mp4"), "-filter_complex", "[0:a]atrim=0:22.8[a]", "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "pcm_s16le", ends);
  await applyLatest(E, [{ op: "import_media", path: ends, id: "ends" }]);
  await api.moments.index(E);
  writeFileSync(transcriptFile(E, ends), readFileSync(transcriptFile(Q, join(Q, "media", "en.mp4"))));
  const cutsOf = (x: any) => x.map((y: any) => [y.start, y.end]), near = (a: number[][], b: number[][]) => a.length === b.length && a.every((v, i) => Math.abs(v[0] - b[i][0]) < 0.07 && Math.abs(v[1] - b[i][1]) < 0.07);
  const cut = api.speech(E) as any, last = cut.passages.at(-1);
  check("time with no sound is silence: the last passage ends in it, measured, as where the silence is recorded", !last.unmeasured && quietAt(last.end) && near(cutsOf(cut.passages), cutsOf(read({ asset: "en" }).passages)), [last, read({ asset: "en" }).passages.at(-1)]);
  // short stretches, and one that reaches the last sentence
  const stretches = [{ min: 6, max: 12 }, { min: 20, max: 30 }].map((range) => [api.shorts.suggest(E, range), api.shorts.suggest(Q, { asset: "en", ...range })] as any[]);
  check("  and suggest_shorts ranks the same stretches, none unmeasured", stretches.every(([there, whole]) => there.candidates.length > 0 && near(cutsOf(there.candidates), cutsOf(whole.candidates))
    && there.candidates.every((c: any) => c.signals.start_in_pause && c.signals.end_in_pause)), stretches.map(([there, whole]) => [cutsOf(there.candidates), cutsOf(whole.candidates), there.candidates.map((c: any) => c.warnings)]));

  console.log("passages: CLI and MCP");
  const cli = runCli(["-p", Q, "read-speech", "--asset", "en", "--query", "grows faster", "--from", 1, "--limit", 5], { author: "cli" });
  const client = new Client({ name: "agentcut-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_TS], env: process.env as Record<string, string> }));
  const r: any = await client.callTool({ name: "read_speech", arguments: { project: Q, asset: "en", query: "grows faster", from: 1, limit: 5 } });
  await client.close();
  const mcp = JSON.parse(r.content[0].text);
  check("read-speech and read_speech answer alike", cli.status === 0 && cli.json.passages.length === 1 && JSON.stringify(cli.json.passages) === JSON.stringify(mcp.passages)
    && cli.json.transcript === mcp.transcript && cli.json.found === mcp.found && cli.json.next === mcp.next, [cli.json ?? cli.stderr, mcp]);
}
