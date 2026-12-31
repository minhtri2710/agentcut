// Leaf module (no project imports): audiofx.ts must not import media.ts, because model.ts imports audiofx.ts.
import { closeSync, openSync, readSync, statSync } from "node:fs";
/** Input arguments for ffmpeg and ffprobe: only local files and pipes are opened. */
export const inp = (path: string) => ["-protocol_whitelist", "file,pipe", "-i", path];
/** A file's sound on the file's clock, as the mix plays it: time it has no sound for, before it starts or in a hole of its timestamps, is silence, not
 *  left out. Every filter chain that reads a file's sound for its times or plays a stretch of it starts with ON_CLOCK (FIRST_PTS: the option of it). */
export const FIRST_PTS = "first_pts=0", ON_CLOCK = `aresample=${FIRST_PTS}`;
/** The whole second a read of the sound from `t` seeks its input to; 0: read from the start. Some way ahead, because a decoder that starts at `t` itself
 *  loses its first moments (MP3) or moves them (-ss 0 on Opus or AAC), and not from before 4 s: an MPEG program stream sought to its second 1 comes out
 *  0.15 s late. */
export const soundSeek = (t: number) => (t >= 4 ? Math.floor(t - 2) : 0);
/** Input arguments for a read of a file's sound. In an MPEG transport or program stream ffmpeg counts times from the first stream the command uses, so a
 *  read of the sound alone would start a late sound at 0; with no stream discarded it counts from the file's start, as a player does. */
export const soundInp = (path: string) => [...(isMpegStream(path) ? ["-discard", "none"] : []), ...inp(path)];
/** by the first bytes, not the name: sync bytes 188 apart (a transport stream; 192 in .m2ts, after a 4-byte stamp) or a program stream's pack header */
function isMpegStream(path: string): boolean {
  const head = Buffer.alloc(197);
  try {
    if (!statSync(path).isFile()) return false;
    const fd = openSync(path, "r");
    try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  } catch { return false; } // a missing or unreadable file: the decode that follows says so
  return (head[0] === 0x47 && head[188] === 0x47) || (head[4] === 0x47 && head[196] === 0x47) || head.readUInt32BE(0) === 0x1ba;
}
/** Decode the first non-cover-art video stream, matching probe's metadata selection. */
export const VIDEO_MAP = ["-map", "0:V:0"] as const;
