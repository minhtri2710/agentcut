// Storage, in the task center: what the project holds by owner (the person's media, exports, fonts and history, never removed; files AgentCut makes and can
// make again; the user cache every project shares), read when the panel opens, and Clean up: a preview of what it removes first, then the removal. Files
// the timeline uses now (its media's transcripts and moment catalogs too, also while a media file is missing), and those an open reader holds (the Play shown, a cached picture's matte), stay.
import { Button } from "@astryxdesign/core/Button";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { fail, show } from "./messages.ts";
import type { Dict } from "./types.ts";

const mb = (x: Dict | undefined) => (x ? (x.mb as number).toFixed(x.mb < 10 ? 1 : 0) : "0");

export function Storage() {
  const [info, setInfo] = useState<Dict | null>(null), [plan, setPlan] = useState<Dict | null>(null), [busy, setBusy] = useState(false);
  const load = () => fetch("/api/storage", { cache: "no-store" }).then((r) => r.json()).then((j) => (j.ok ? setInfo(j) : fail(j.error)), () => {});
  useEffect(() => { void load(); }, []);
  if (!info) return <div id="storage" className="mut">{t("stoReading")}</div>;
  const u = info.user as Dict, gen = { mb: (info.cache.mb as number) + (info.previews.mb as number) };
  const preview = () => { setBusy(true); api("/api/storage/clean", { dry_run: true }).then((r) => setPlan(r), fail).finally(() => setBusy(false)); };
  const clean = () => {
    setBusy(true);
    api("/api/storage/clean", {}).then((r) => { show("ok", t("stoCleaned", r.removed.files, mb(r.removed))); setPlan(null); return load(); }, fail).finally(() => setBusy(false));
  };
  return (
    <div id="storage">
      <div className="ihead">{t("stoTitle")}</div>
      <div className="row mut"><span>{t("stoUser")}</span><span className="grow" /><span className="mono" id="sto-user">{mb({ mb: [u.media, u.renders, u.fonts, u.history].reduce((n, x) => n + x.mb, 0) })} MB</span></div>
      <div className="row mut"><span>{t("stoMade")}</span><span className="grow" /><span className="mono" id="sto-gen">{mb(gen)} MB</span></div>
      <div className="row mut"><span>{t("stoShared")}</span><span className="grow" /><span className="mono" id="sto-shared">{mb(info.shared.proxies)} / {info.shared.proxies.max_mb} MB</span></div>
      <div className="row"><span>{t("stoFree", mb(info.reclaimable))}</span><span className="grow" />
        {plan
          ? <Button size="sm" id="sto-clean" label={t("stoCleanN", plan.removed.files, mb(plan.removed))} isDisabled={busy || !plan.removed.files} onClick={clean} />
          : <Button size="sm" variant="ghost" id="sto-preview" label={t("stoPreview")} tooltip={t("stoPreviewTitle")} isDisabled={busy || !info.reclaimable.files} onClick={preview} />}
      </div>
      {plan && plan.held.length > 0 && <div className="mut" id="sto-held">{t("stoHeld", plan.held.length)}</div>}
    </div>
  );
}
