// Creative directions: named, reusable choices of mood (look), framing (motion), pacing (shot lengths), transitions, beat alignment, typography and the mix.
// Plain data in a leaf module, so the server (apply_direction, ops-direction.ts) and the page (the Templates rail) share one list. A direction writes ordinary
// fields of the clips that are already there (nothing is created, so every id stays), and the person or agent edits them like any other.
export interface Direction {
  doc: string;
  /** mood: the colour look of the shots on the primary storyline */
  look: string;
  /** framing: the continuous motion of each shot */
  motion: string;
  /** the transition into every shot but the first */
  transition: { type: string; duration: number };
  /** pacing: a shot outside [shortest, longest] s is cut or held to a length inside it; the lengths vary so the cut never runs at one pace */
  shot: [number, number];
  /** typography: the preset of every title and of every captions clip */
  text: string;
  caption: string;
  /** beat alignment: a cut every N beats of the music bed (0: the cuts keep their lengths) */
  beats: number;
  /** the mix: the music tracks' gain and how far they duck under a voice (dB) */
  music: { volume: number; duck: number };
}

export const DIRECTIONS: Record<string, Direction> = {
  tender: { doc: "emotional: warm film look, slow drifts, long dissolves, held shots, a quiet bed that gives way to the voice",
    look: "portra", motion: "ken_burns", transition: { type: "crossfade", duration: 0.7 }, shot: [3, 5], text: "quote", caption: "clean", beats: 4, music: { volume: 0.7, duck: -14 } },
  playful: { doc: "comedy: saturated colour, quick cuts, punchy zooms, stickers and word-by-word captions, music under the jokes",
    look: "vivid", motion: "pulse", transition: { type: "zoom", duration: 0.2 }, shot: [0.8, 1.6], text: "sticker", caption: "bold_pop", beats: 1, music: { volume: 0.5, duck: -22 } },
  cinematic: { doc: "cinematic: teal and orange grade, slow push-ins, dips to black, wide-spaced thin titles, a full bed",
    look: "teal_orange", motion: "zoom_slow", transition: { type: "dip_black", duration: 0.8 }, shot: [4, 6], text: "cinematic", caption: "reveal", beats: 4, music: { volume: 0.85, duck: -16 } },
};
/** the lengths a direction cycles through inside its range, as shares of it: a run of shots never has one length (review's pacing_monotone) */
export const SHOT_PATTERN = [0.5, 0, 1, 0.25, 0.75];
