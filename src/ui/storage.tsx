// Storage, in the task center: what the project holds by owner (the person's media, exports, fonts and history, never removed; files AgentCut makes and can
// make again; the user cache every project shares), read when the panel opens, and Clean up: a preview of what it removes first, then the removal. Files
// the timeline uses now (its media's transcripts and moment catalogs too, also while a media file is missing), and those an open reader holds (the Play shown, a cached picture's matte), stay. What every
// project shares (the HDR LUTs, the analyses made with no project open) has a Clean up of its own.
import { Button } from "@astryxdesign/core/Button";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { t } from "./i18n.ts";
import { fail, show } from "./messages.ts";
import type { Dict } from "./types.ts";

const mb = (x: Dict | undefined) => (x ? (x.mb as number).toFixed(x.mb < 10 ? 1 : 0) : "0");

/** Clean up of one area (none: the project's own files): the button previews what goes, then removes it. `id` starts the ids of its elements. */
function CleanUp({ id, area, text, title, files, done }: { id: string; area?: string; text: string; title: string; files: number; done: () => Promise<void> }) {
  const [plan, setPlan] = useState<Dict | null>(null), [busy, setBusy] = useState(false);
  const preview = () => { setBusy(true); api("/api/storage/clean", { area, dry_run: true }).then((r) => setPlan(r), fail).finally(() => setBusy(false)); };
  const clean = () => {
    setBusy(true);
    api("/api/storage/clean", { area }).then((r) => { show("ok", t("stoCleaned", r.removed.files, mb(r.removed))); setPlan(null); return done(); }, fail).finally(() => setBusy(false));
  };
  return (
    <>
      <div className="row"><span>{text}</span><span className="grow" />
        {plan
          ? <Button size="sm" id={`${id}-clean`} label={t("stoCleanN", plan.removed.files, mb(plan.removed))} isDisabled={busy || !plan.removed.files} onClick={clean} />
          : <Button size="sm" variant="ghost" id={`${id}-preview`} label={t("stoPreview")} tooltip={title} isDisabled={busy || !files} onClick={preview} />}
      </div>
      {plan && plan.held.length > 0 && <div className="mut" id={`${id}-held`}>{t("stoHeld", plan.held.length)}</div>}
    </>
  );
}

export function Storage() {
  const [info, setInfo] = useState<Dict | null>(null);
  const load = () => fetch("/api/storage", { cache: "no-store" }).then((r) => r.json()).then((j) => (j.ok ? setInfo(j) : fail(j.error)), () => {});
  useEffect(() => { void load(); }, []);
  if (!info) return <div id="storage" className="mut">{t("stoReading")}</div>;
  const u = info.user as Dict, gen = { mb: (info.cache.mb as number) + (info.previews.mb as number) }, { luts, analyses, proxies } = info.shared as Dict;
  return (
    <div id="storage">
      <div className="ihead">{t("stoTitle")}</div>
      <div className="row mut"><span>{t("stoUser")}</span><span className="grow" /><span className="mono" id="sto-user">{mb({ mb: [u.media, u.renders, u.fonts, u.history].reduce((n, x) => n + x.mb, 0) })} MB</span></div>
      <div className="row mut"><span>{t("stoMade")}</span><span className="grow" /><span className="mono" id="sto-gen">{mb(gen)} MB</span></div>
      {info.missing_media && <div id="sto-missing">{t("stoMissing", (info.missing_media as string[]).join(", "))}</div>}
      {info.warnings && <div id="sto-large">{t("stoLarge", (gen.mb / 1024).toFixed(1))}</div>}
      <CleanUp id="sto" text={t("stoFree", mb(info.reclaimable))} title={t("stoPreviewTitle")} files={info.reclaimable.files} done={load} />
      <div className="row mut"><span>{t("stoShared")}</span><span className="grow" /><span className="mono" id="sto-shared">{mb(proxies)} / {proxies.max_mb} MB</span></div>
      <div className="row mut"><span>{t("stoMadeShared")}</span><span className="grow" /><span className="mono" id="sto-made-shared">{mb({ mb: luts.mb + analyses.mb })} MB</span></div>
      <CleanUp id="sto-all" area="shared" text={t("stoSharedNote")} title={t("stoSharedTitle")} files={luts.files + analyses.files} done={load} />
    </div>
  );
}
