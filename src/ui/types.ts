// What the page reads from /api/state, /api/ops and the job events. Imports nothing, so it typechecks in the page program (DOM, no node)
// and in the root program (node, no DOM).
import type { Note } from "../notes.ts";
export type Dict = Record<string, any>;
export type Op = Dict;
export type Clip = { id: string; type: string; [field: string]: any };
export type Track = { id: string; kind?: string; magnetic?: boolean; muted?: boolean; hidden?: boolean; locked?: boolean; denoise?: unknown; clips: Clip[] };
export type Asset = { kind: string; path?: string; duration?: number; has_audio?: boolean };
export type Timeline = {
  name?: string;
  settings: { width: number; height: number; fps: number; motion_blur?: boolean; loop_playback?: boolean };
  tracks: Track[];
  assets: Record<string, Asset>;
  markers?: { t: number | string; label?: string }[];
};
export type HistoryEntry = { label?: string; author?: string; movedBy?: string; why?: string; revision: number; time?: number };
export type Issue = { level: "error" | "warning"; path: string; message: string; hint?: string };
export type State = {
  revision: number;
  duration: number;
  errors?: number;
  warnings?: number;
  issues?: Issue[]; // the first errors, then warnings (at most 15)
  timeline: Timeline;
  voice: { gpu: boolean; load_s: number; rate: number; memory_gb: number; mb_per_s: number; blocked: "platform" | "memory" | null }; // the roformer voice model on the server's machine (vision.ts voiceFacts)
  history: { undo: HistoryEntry[]; redo: HistoryEntry[]; total: { undo: number; redo: number }; cap: number };
};
export type ApiError = {
  code?: string;
  message?: string;
  hint?: string;
  issues?: { path: string; message: string; hint?: string }[];
  models?: { model: string; approx_mb: number; python_packages?: { download_mb: number; disk_mb: number } }[];
  note?: Note;
  reason?: "small" | "dark" | "clipped" | "grey" | "matte"; // match_color's refusal, with the clip it is about
  clip?: string;
};
export type Download = { model: string; bytes: number; total_bytes: number };
export type Job = {
  id: string;
  kind?: string;
  status: string;
  progress: number;
  url?: string;
  stream?: string; // a quick Play's video while it renders (/api/play/<id>)
  sheet_url?: string;
  error?: ApiError;
  download?: Download;
  result?: Dict;
  started?: number;
  finished?: number;
  joined?: boolean; // the request that answered with it joined a job another request started (a shared Play, a running prepare)
};
