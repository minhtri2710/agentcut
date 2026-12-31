// The server's tables the page holds, by the name scripts/build-ui.ts substitutes each under (a bundler define). src/ui/tables.ts reads them.
import { COMPRESSORS, EQ_PRESETS } from "./audiofx.ts";
import { GRADE_FIELDS, GRADE_RANGES, LOOKS } from "./color.ts";
import { FIELD_SECTION_NAMES } from "./field-sections.ts";
import { CODECS, INTERCHANGE_NAMES, MP4_FAMILY, QUALITIES, RENDER_EXTS, SUBTITLED } from "./formats.ts";
import { LIBRARY } from "./library.ts";
import { COMPOSITIONS } from "./motion.ts";
import { TEMPLATES } from "./presets.ts";
import * as M from "./model.ts";

/** The inspector form's tables, from the model's own: each section's fields once ([json types, doc]), the sections and keys each clip type has (fieldsFor), the value lists of the fields that name one,
 *  the keyframe props and easings, and the boolean fields that are on unless set false. */
const SECTIONS = FIELD_SECTION_NAMES.map((n) => [n, M.FIELD_SECTIONS[n]] as const);
const FORM = {
  fields: Object.fromEntries(SECTIONS),
  types: Object.fromEntries(M.CLIP_TYPES.map((t) => { const has = M.fieldsFor(t), seen = new Set<string>(); return [t, SECTIONS.map(([n, f]) => [n, Object.keys(f).filter((k) => k in has && !seen.has(k) && seen.add(k))]).filter(([, ks]) => ks.length)]; })),
  enums: { position: M.POSITIONS, blend: M.BLENDS, fit: M.FITS, stem: M.STEMS, stem_model: M.STEM_SEPARATORS, align: M.ALIGNS, style: M.CAPTION_STYLES, shape: M.SHAPES, enter: M.ENTER_EXIT, exit: M.ENTER_EXIT,
    transition: M.TRANSITIONS, motion: M.MOTIONS, eq: Object.keys(EQ_PRESETS), compressor: Object.keys(COMPRESSORS), look: Object.keys(LOOKS) },
  animatable: M.ANIMATABLE.filter((p) => p !== "corners"), // four points a key: the page's one-number keyframe editor cannot hold them
  easings: M.EASINGS,
  onUnlessFalse: M.ON_UNLESS_FALSE,
  ranges: { speed: [M.SPEED_MIN, M.SPEED_MAX], volume: [0, M.VOLUME_MAX] },
  gradeRanges: GRADE_RANGES,
  grade: Object.entries(GRADE_FIELDS).filter(([, [t]]) => t.length === 1 && (t[0] === "number" || t[0] === "string")).map(([k, [, doc]]) => [k, doc]),
};

/** The export dialog's lists (src/formats.ts): what render writes, the outputs that take a subtitle track, the codecs an .mp4 takes, the qualities, and the
 *  MP4 family the page plays in its own player and offers to download. */
const OUT = { formats: RENDER_EXTS, subtitled: SUBTITLED, mp4Codecs: Object.entries(CODECS).filter(([, c]) => c.exts.includes(".mp4")).map(([k]) => k), qualities: QUALITIES, playable: MP4_FAMILY, handoff: INTERCHANGE_NAMES };

/** name -> value (build-ui.ts substitutes __NAME__); the MOT and TPL tables hold what the page shows of each entry */
export const DEFINES = {
  FORM,
  OUT,
  LIB: LIBRARY,
  MOT: Object.fromEntries(Object.entries(COMPOSITIONS).map(([k, v]) => [k, { doc: v.doc, track: v.track, duration: v.duration, params: v.params }])),
  TPL: Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { doc: v.doc, args: v.args }])),
};
