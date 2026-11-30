// Public barrel for the timeline data model: schema tables & types (schema.ts), layout resolution (layout.ts),
// timeline validation (validate.ts), parsing/errors (parse.ts), and colour-space conversion rules (color.ts).
export * from "./parse.ts";
export { COLOR_SPACES, colourIssue, CONVERSIONS, conversionChain, conversionFor, matrixFor, NO_MATRIX } from "./color.ts";
export * from "./schema.ts";
export * from "./layout.ts";
export * from "./validate.ts";
