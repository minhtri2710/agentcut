// The clip types and how the renderer treats each. A leaf module: schema.ts, pair.ts, render.ts and the page share it.

/** Every clip type, with the prefix of the ids newId gives its clips. */
export const CLIP_PREFIX = { video: "vid", image: "img", text: "txt", captions: "cap", shape: "shp", color: "col", audio: "aud", lottie: "lot", compound: "cmp", gap: "gap" } as const;
export type ClipType = keyof typeof CLIP_PREFIX;
export const CLIP_TYPES: string[] = Object.keys(CLIP_PREFIX);
/** The clips that are words on screen; a preset's box or bar behind the words is part of the clip. */
export const TEXTY: ReadonlySet<string> = new Set<ClipType>(["text", "captions"]);
/** The clip types the renderer draws: every type but audio and gap. */
export const VISUAL_TYPES: ReadonlySet<string> = new Set(CLIP_TYPES.filter((t) => t !== "audio" && t !== "gap"));
/** Does the renderer draw this clip: a visual type and not disabled. skipText leaves text and captions out (render.ts black-frame scan). */
export const drawn = (c: { type: string; enabled?: boolean }, skipText = false) => c.enabled !== false && VISUAL_TYPES.has(c.type) && !(skipText && TEXTY.has(c.type));
