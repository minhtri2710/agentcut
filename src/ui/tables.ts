// The server's tables (src/ui-defines.ts), which scripts/build-ui.ts substitutes (a bundler define) for __FORM__, __OUT__, __LIB__ and __TPL__ wherever those names
// appear. Each name is read only here, so each table's text is in the bundle once; scripts/check.ts refuses the names in any other file.
export const FORM = __FORM__;
export const OUT = __OUT__;
export const LIB = __LIB__;
export const TPL = __TPL__;
export const MOT = __MOT__;
