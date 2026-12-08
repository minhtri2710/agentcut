import { useRef, useState } from "react";
import { api, appliedText, showQueuedProposal } from "./api.ts";
import { t } from "./i18n.ts";
import { fail, show } from "./messages.ts";
import { S } from "./state.ts";
import { reloadState } from "./sync.ts";
import type { ApiError, Op } from "./types.ts";

type Draft = { text: string; base: string; revision: number };

export function useFieldDraft(value: string, build: (raw: string) => Op, label: string, blocked = false) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<{ text: string; revision: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const lock = useRef(false), revision = S().revision;
  const current = saved && revision < saved.revision ? saved.text : value;
  const conflict = !!draft && draft.base !== current;
  const edit = (text: string) => {
    if (!lock.current) setDraft((d) => text === current ? null : { text, base: d?.base ?? current, revision: d?.revision ?? revision });
  };
  const commit = async (keepMine = false, text = draft?.text) => {
    const d = draft ?? (text === undefined ? null : { text, base: current, revision });
    if (blocked || !d || text === undefined || text === current || lock.current || error?.code === "conflict" || (conflict && !keepMine)) return;
    lock.current = true; setSaving(true); setError(null);
    try {
      const baseRevision = keepMine || (d.revision < revision && d.base === current) ? revision : d.revision;
      const result = await api("/api/ops", { ops: [build(text)], label, revision: baseRevision });
      if (result.proposed) {
        setSaved(null); setDraft(null);
        showQueuedProposal();
        return;
      }
      setSaved({ text, revision: result.revision });
      setDraft(null);
      show("ok", appliedText(result));
    } catch (e) {
      setError(e as ApiError); fail(e as ApiError);
    } finally { lock.current = false; setSaving(false); }
  };
  const reload = async () => {
    if (lock.current) return;
    lock.current = true; setSaving(true);
    try { await reloadState(); setError(null); }
    catch (e) { fail(e as ApiError); }
    finally { lock.current = false; setSaving(false); }
  };
  const status = saving ? "fieldSaving" : error ? "fieldFailed" : draft ? "fieldUnsaved" : saved ? "fieldSaved" : null;
  return {
    text: draft?.text ?? current, edit, commit, saving, hasDraft: !!draft,
    discard: () => { setDraft(null); setError(null); },
    feedback: status && <div className="field-feedback">
      <span role="status">{t(status)}</span>
      {draft && blocked && <div>{t("fieldAnimated")}</div>}
      {conflict && <div>
        <div>{t("fieldMine", draft!.text)}</div><div>{t("fieldRemote", current)}</div>
        <button type="button" disabled={blocked || saving || error?.code === "conflict"} onClick={() => commit(true)}>{t("fieldKeep")}</button>
        <button type="button" disabled={saving} onClick={() => { setDraft(null); setError(null); }}>{t("fieldUseRemote")}</button>
      </div>}
      {error?.code === "conflict" && <button type="button" disabled={saving} onClick={reload}>{t("fieldReload")}</button>}
      {draft && !blocked && !conflict && !saving && error?.code !== "conflict" && <button type="button" onClick={() => commit()}>{t("fieldRetry")}</button>}
    </div>,
  };
}
