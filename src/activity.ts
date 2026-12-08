import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { inp, VIDEO_MAP } from "./ffinput.ts";
import { probe } from "./media.ts";
import { COLOR_SPACES, EditError, NO_MATRIX, round6 } from "./model.ts";
import { spawnChild, stopOnAbort, terminate } from "./proc.ts";
import { checkDir, writeFile } from "./safe-write.ts";
import type { Rect, Region } from "./zoom-keys.ts";

const W = 160, H = 90, PIXELS = W * H;
const MAX_AREA = 0.34;
type Box = [number, number, number, number]; // left, top, right, bottom in scan pixels

// Histogram-based local-change detector inspired by Sous Chef (MIT).
function bounds(hist: Uint16Array, n: number): [number, number] {
  const tail = n * 0.02;
  let a = 0, b = hist.length, count = 0;
  while ((count += hist[a]) <= tail) a++;
  count = 0;
  while ((count += hist[b - 1]) <= tail) b--;
  return [a, b];
}

function detector(fps: number) {
  const rows = new Uint16Array(H), cols = new Uint16Array(W);
  const regions: Region[] = [];
  let burst: { first: number; last: number; hits: number; box: Box; prev: Box } | undefined;
  const flush = (limit = Infinity) => {
    if (!burst) return;
    const { first, last, box: [l, t, r, b], hits } = burst;
    const end = Math.min(limit, last + 1 / fps), duration = end - first;
    const area = ((r - l) * (b - t)) / PIXELS;
    if (hits >= 2 && area <= MAX_AREA && duration >= 1.5 - 1e-9) {
      const score = (1 - area / MAX_AREA) * 0.6 + Math.min(1, duration / 6) * 0.25 + Math.min(1, hits / (duration * fps)) * 0.15;
      regions.push({ start: round6(first), end: round6(end), rect: [l / W, t / H, (r - l) / W, (b - t) / H], score: round6(score) });
    }
    burst = undefined;
  };
  return {
    regions, flush,
    diff(previous: Buffer, current: Buffer, at: number) {
      if (burst && at - burst.last > Math.max(1.6, 1 / fps)) flush();
      rows.fill(0); cols.fill(0);
      let n = 0, i = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++, i++) {
        const d = previous[i] - current[i];
        if (d > 22 || d < -22) { rows[y]++; cols[x]++; n++; }
      }
      if (n > PIXELS * 0.14) { flush(at); return; }
      if (n < PIXELS * 0.0006) return;
      const [l, r] = bounds(cols, n), [t, b] = bounds(rows, n);
      if ((r - l) * (b - t) > MAX_AREA * PIXELS) { flush(at); return; }
      if (burst) {
        const [pl, pt, pr, pb] = burst.prev, [bl, bt, br, bb] = burst.box;
        const joined: Box = [Math.min(l, bl), Math.min(t, bt), Math.max(r, br), Math.max(b, bb)];
        if (Math.abs(l + r - pl - pr) > 0.6 * W || Math.abs(t + b - pt - pb) > 0.6 * H ||
          (joined[2] - joined[0]) * (joined[3] - joined[1]) > MAX_AREA * PIXELS) flush(at);
        else { burst.last = at; burst.hits++; burst.box = joined; burst.prev = [l, t, r, b]; return; }
      }
      burst = { first: at, last: at, hits: 1, box: [l, t, r, b], prev: [l, t, r, b] };
    },
  };
}

export async function analyzeActivity(source: string, fps = 2, signal?: AbortSignal) {
  if (!Number.isFinite(fps) || fps < 1 || fps > 12) throw new EditError("activity fps must be 1..12", "bad_value", "use fps=2 for screen recordings");
  const st = statSync(source, { throwIfNoEntry: false, bigint: true });
  if (!st?.isFile()) throw new EditError(`no media file at ${source}`, "not_found", "pass a local video file as src");
  const base = resolve(process.env.AGENTCUT_CACHE ?? join(homedir(), ".cache", "agentcut"));
  const key = createHash("sha256").update(JSON.stringify(["activity-v2", source, String(st.ino), String(st.dev), String(st.size), String(st.mtimeNs), String(st.ctimeNs), fps])).digest("hex");
  const file = join(base, "activity", `${key}.json`);
  signal?.throwIfAborted();
  try {
    checkDir(base, join(base, "activity"));
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      const hit = JSON.parse(readFileSync(file, "utf8"));
      if (hit.key === key && Array.isArray(hit.regions)) return { source, fps, cached: true, regions: hit.regions as Region[] };
    }
  } catch (e) { if (!(e instanceof Error)) throw e; }
  const asset = await probe(source, { activity: true });
  if (asset.kind !== "video") throw new EditError(`activity needs a video: ${source}`, "bad_type", "pass a local video file as src");
  const start = Number(asset.video_start ?? 0);
  const matrix = COLOR_SPACES.includes(asset.color_space) || NO_MATRIX.includes(asset.color_space) ? "" : "setparams=colorspace=unknown,";
  signal?.throwIfAborted();
  const child = spawnChild("ffmpeg", ["-v", "error", "-nostdin", ...inp(source), ...VIDEO_MAP,
    "-vf", `${matrix}setpts=PTS-STARTPTS,fps=${fps},scale=${W}:${H}:flags=area,format=gray`, "-threads", "1", "-f", "rawvideo", "pipe:1"],
    { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr!.on("data", (b: Buffer) => { if (err.length < 400) err += b.toString("utf8", 0, 400 - err.length); });
  const closed = new Promise<number | null>((done) => {
    child.once("error", (e) => { err = e.message; });
    child.once("close", done);
  });
  stopOnAbort(child, signal);
  const scan = detector(fps);
  let prev = Buffer.allocUnsafe(PIXELS), next = Buffer.allocUnsafe(PIXELS), used = 0, n = 0;
  try {
    for await (const chunk of child.stdout! as AsyncIterable<Buffer>) {
      signal?.throwIfAborted();
      for (let off = 0; off < chunk.length;) {
        const bytes = Math.min(PIXELS - used, chunk.length - off);
        chunk.copy(next, used, off, off + bytes);
        used += bytes; off += bytes;
        if (used !== PIXELS) continue;
        if (n > 0) scan.diff(prev, next, n / fps);
        n++; used = 0;
        const swap = prev; prev = next; next = swap;
      }
    }
  } catch (e) {
    terminate(child);
    await closed;
    signal?.throwIfAborted();
    throw new EditError(`cannot read activity frames from ${source}: ${err || String(e)}`, "decode_failed", "check that the first video stream decodes with FFmpeg");
  }
  const status = await closed;
  signal?.throwIfAborted();
  if (status !== 0 || used || !n) throw new EditError(`cannot read activity frames from ${source}${err ? `: ${err.trim()}` : ""}`, "decode_failed", "pass a decodable video at least one sample long or raise fps");
  scan.flush(n / fps);
  if (start) for (const region of scan.regions) {
    region.start = round6(region.start + start);
    region.end = round6(region.end + start);
  }
  try { writeFile(file, JSON.stringify({ key, regions: scan.regions }), base); }
  catch (e) { if (!(e instanceof EditError && ["not_writable", "unsafe_path", "unsupported_fs"].includes(e.code))) throw e; }
  return { source, fps, cached: false, regions: scan.regions };
}
