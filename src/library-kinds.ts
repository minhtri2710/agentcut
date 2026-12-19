// The kinds of library item (library.ts LIBRARY): one rail tab each on the page. A leaf module, so the page and the server share the list.
export const LIBRARY_KINDS = ["look", "effect", "transition", "text", "caption", "motion"] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];
export const isLibraryKind = (k: unknown): k is LibraryKind => (LIBRARY_KINDS as readonly unknown[]).includes(k);
