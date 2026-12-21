// Decoded frames kept across seeks (media.ts FrameSource, interactive reads only): a seek to a slot some source of the same file and picture already decoded needs no new ffmpeg.
// Two process-wide stores (32 MiB video + 96 MiB stills), each capped in bytes AND in entries, least recently used first out. A frame is named by what shapes its pixels (the source's pixelKey: filter chain, decoder, rate, FFmpeg),
// the file's version (file-stamp.ts) and that of every external file a filter reads, its in-point and the container's start, and the slot, so a changed file or another grid never answers for it. Frames are never written after they are stored.
// A picture's long name is held once (an id with a count of its frames), so the entries cost a few bytes each however small the frames are.

export const FRAME_STORE_BYTES = 32 * 1024 * 1024;
const STILL_STORE_BYTES = 96 * 1024 * 1024; // fit none keeps native pixels even in a small preview: a 24 MP RGBA still takes 96,000,000 bytes
export const FRAME_STORE_ENTRIES = 1024;

class FrameStore {
  constructor(public capBytes: number) {}
  capEntries = FRAME_STORE_ENTRIES;
  bytes = 0;
  private pictures = new Map<string, { id: number; n: number }>(); // picture key -> its id and how many frames it holds
  private byId = new Map<number, string>();
  private frames = new Map<string, Buffer>(); // "id:slot" -> frame; insertion order is use order
  private next = 0;
  get size() { return this.frames.size; }

  get(key: string, k: number): Buffer | undefined {
    const p = this.pictures.get(key);
    if (!p) return undefined;
    const id = p.id + ":" + k, f = this.frames.get(id);
    if (f) { this.frames.delete(id); this.frames.set(id, f); }
    return f;
  }

  /** Keeps a copy of `frame` (the stream hands out buffers it reuses). */
  put(key: string, k: number, frame: Buffer) {
    if (frame.length > this.capBytes) return;
    let p = this.pictures.get(key);
    if (p && this.frames.has(p.id + ":" + k)) { this.get(key, k); return; }
    // a frame handed out stays valid for whoever holds it (a layer waiting on its siblings), so an evicted buffer is dropped, never reused
    while (this.frames.size && (this.bytes + frame.length > this.capBytes || this.frames.size >= this.capEntries)) this.evict();
    p = this.pictures.get(key); // the eviction may have dropped this very picture
    if (!p) { p = { id: this.next++, n: 0 }; this.pictures.set(key, p); this.byId.set(p.id, key); }
    this.frames.set(p.id + ":" + k, Buffer.from(frame));
    p.n++;
    this.bytes += frame.length;
  }

  private evict() {
    const [old] = this.frames.keys(), gone = this.frames.get(old)!, id = Number(old.slice(0, old.indexOf(":")));
    this.frames.delete(old);
    this.bytes -= gone.length;
    const key = this.byId.get(id)!, p = this.pictures.get(key)!;
    if (--p.n === 0) { this.pictures.delete(key); this.byId.delete(id); }
  }

  clear() { this.frames.clear(); this.pictures.clear(); this.byId.clear(); this.bytes = 0; }
}

export const frameStore = new FrameStore(FRAME_STORE_BYTES);
/** Decoded stills (an image clip's one picture), apart: the frames a video scrub keeps would push them out of the store above long before the playhead is back on the photo. */
export const stillStore = new FrameStore(STILL_STORE_BYTES);
