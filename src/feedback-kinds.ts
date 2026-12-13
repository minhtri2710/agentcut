// The kinds of feedback note (feedback.ts addNote). A leaf module, so the guide (docs.ts, which imports no package), the CLI help and the MCP schema share the list.
export const FEEDBACK_KINDS = ["bug", "missing_feature", "friction", "performance", "docs", "idea", "praise"] as const;
