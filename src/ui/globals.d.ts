/** the inspector form's tables from src/model.ts (src/ui-defines.ts FORM): section -> field -> [json types, doc]; clip type -> [section, keys][]; field -> values; grade [key, doc][] */
declare const __FORM__: {
  fields: Record<import("../field-sections.ts").FieldSection, Record<string, [string[], string]>>;
  types: Record<string, [import("../field-sections.ts").FieldSection, string[]][]>;
  enums: Record<string, string[]>;
  /** the keyframe props (ANIMATABLE) and easings (EASINGS) */
  animatable: string[];
  easings: string[];
  /** the boolean clip fields that are on unless set false, with the clip types each is on for (ON_UNLESS_FALSE) */
  onUnlessFalse: Record<string, string[]>;
  /** [lowest, highest] of the numbers the page sets with a slider */
  ranges: { speed: [number, number]; volume: [number, number] };
  /** the grade's numbers: [lowest, highest, neutral] (color.ts GRADE_RANGES) */
  gradeRanges: Record<string, [number, number, number]>;
  grade: [string, string][];
};
/** the export dialog's lists from src/formats.ts (src/ui-defines.ts OUT): render extensions, the ones with a subtitle track, .mp4 codecs, qualities,
 *  the MP4 family the page plays and offers to download, and the hand-off formats */
declare const __OUT__: { formats: string[]; subtitled: string[]; mp4Codecs: string[]; qualities: string[]; playable: string[]; handoff: string[] };
/** the library's items (src/library.ts LIBRARY): kind -> names, each previewed at /api/library/<kind>/<name> */
declare const __LIB__: Record<import("../library-kinds.ts").LibraryKind, string[]>;
/** the templates (src/presets.ts TEMPLATES): name -> doc and args, each arg with its kind (media, audio, visual, text, lines, items, number, color, text_preset, transition) */
/** the motion compositions (src/motion.ts COMPOSITIONS): name -> doc, track, default length and each param's kind, limits, default and doc */
declare const __MOT__: Record<string, { doc: string; track: string; duration: number; params: Record<string, { type: "text" | "number" | "color" | "enum" | "path"; doc: string; required?: true; max?: number; min?: number; default?: string | number; values?: string[] }> }>;
declare const __TPL__: Record<string, { doc: string; args: Record<string, { kind: string; doc: string; required?: true }> }>;
