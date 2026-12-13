// The sections a clip's fields fall in (schema.ts FIELD_SECTIONS, one field table each), in the order the page's form shows them.
// A leaf module, so the page's form and its i18n keys (sec_<section>) are checked against the same list.
export const FIELD_SECTION_NAMES = ["clip", "layer", "media", "audio", "text", "captions", "shape", "color", "lottie", "compound"] as const;
export type FieldSection = (typeof FIELD_SECTION_NAMES)[number];
