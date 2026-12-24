// What a run produced: per-photo size changes, and every way to take the
// files away (one by one, ZIP, a folder, the share sheet) or keep working
// on them here.

import { useEffect, useMemo, useRef, useState } from "react";
import type { CompressNote } from "./engine/run/optimize.ts";
import type { Output, StepNote } from "./engine/run/types.ts";
import { canSaveToFolder, canShare, download, downloadZip, saveToFolder, share } from "./files.ts";
import { bytes, delta, errorText, photos as nPhotos, useLang } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { beforeLeaving } from "./leaving.ts";
import type { Outcome } from "./run.ts";
import { reportsOf } from "./run.ts";
import type { ToolDef } from "./tools/types.ts";
import { accession, workspace } from "./workspace.ts";

const DISPLAYABLE = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/bmp", "image/x-icon"]);

const NOTES: Record<CompressNote | StepNote, [string, string]> = {
  "kept-original": ["Already as small as it gets: original kept", "Déjà au plus léger : original conservé"],
  "already-fits": ["Already under the target size", "Déjà sous le poids visé"],
  downscaled: ["Shrunk to reach the target size", "Réduite pour atteindre le poids visé"],
  "target-missed": ["Could not reach the target size", "Impossible d'atteindre le poids visé"],
  "lossless-jpeg": ["JPEG cannot be recompressed losslessly: original kept", "Un JPEG ne se recompresse pas sans perte : original conservé"],
  animated: ["Animated: kept as it is, a still image would lose the movement", "Animée : gardée telle quelle, une image fixe perdrait le mouvement"],
  "first-frame": ["Animated: only its first frame was saved", "Animée : seule sa première image a été enregistrée"],
  "no-face": ["No face found: nothing was blurred", "Aucun visage trouvé : rien n'a été flouté"],
  "source-unwritable": ["This format cannot be written in a browser: saved in the most compact one that can", "Ce format ne s'écrit pas dans un navigateur : enregistré dans le plus compact possible"],
};

/** The workspace holds photos: a PDF, a text or a style sheet there could be neither used nor downloaded. */
const isPhoto = (f?: Output) => Boolean(f?.mime.startsWith("image/"));

interface Row {
  key: string;
  outcome: Outcome;
  file?: Output;
  url?: string;
}

export function Results({ tool, outcomes, onBack }: { tool: ToolDef; outcomes: Outcome[]; onBack: () => void }) {
  const { t, lang } = useLang();
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [taken, setTaken] = useState<Set<string>>(new Set());
  /** Where each result went among the photos, to say there too that it is safe. */
  const placed = useRef(new Map<string, string>());
  const [message, setMessage] = useState("");

  const rows: Row[] = useMemo(
    () =>
      outcomes.flatMap((o, i): Row[] =>
        o.files.length
          ? o.files.map((f, j) => ({ key: `${i}/${j}`, outcome: o, file: f, url: DISPLAYABLE.has(f.mime) && f.bytes.length < 40_000_000 ? URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.mime })) : undefined }))
          : [{ key: `${i}`, outcome: o }],
      ),
    [outcomes],
  );
  useEffect(() => () => rows.forEach((r) => r.url && URL.revokeObjectURL(r.url)), [rows]);

  const files = rows.flatMap((r) => (r.file ? [r.file] : []));
  const failed = outcomes.filter((o) => o.error);
  const perPhoto = tool.input === "image" && outcomes.every((o) => o.files.length <= 1);
  const before = outcomes.reduce((n, o) => n + (o.files.length ? o.inputs.reduce((m, p) => m + p.size, 0) : 0), 0);
  const after = files.reduce((n, f) => n + f.bytes.length, 0);
  // By place, not by name: photos from two folders often share theirs.
  const noteOf = (o: Outcome): CompressNote | StepNote | undefined => {
    const [r] = reportsOf<{ note?: CompressNote | StepNote; firstFrame?: boolean }>([o]);
    return r?.note ?? (r?.firstFrame ? "first-frame" : undefined);
  };

  const saved = files.length > 0 && rows.every((r) => !r.file || taken.has(r.key));
  /** These results are on the device now. */
  const take = (list: Row[]) => {
    setTaken((s) => new Set([...s, ...list.map((r) => r.key)]));
    workspace.saved(list.flatMap((r) => placed.current.get(r.key) ?? []));
  };

  // Leaving the page would lose results that were never taken away.
  useEffect(() => {
    if (saved || !files.length) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [saved, files.length]);

  /** Neither taken away nor put among the photos: gone as soon as this list is. */
  const atRisk = rows.some((r) => r.file && !taken.has(r.key) && !kept.has(r.key));
  const leave = () => confirm(t("These results are not downloaded yet, and leaving loses them. Leave anyway?", "Ces résultats ne sont pas encore téléchargés, et quitter les perd. Quitter quand même ?"));
  // The same for another page of the site.
  useEffect(() => (atRisk ? beforeLeaving(leave) : undefined), [atRisk, lang]);

  const keep = (r: Row) => {
    if (!r.file || !isPhoto(r.file)) return;
    const src = r.outcome.inputs[0];
    const file = new Blob([r.file.bytes as BlobPart], { type: r.file.mime });
    const unsaved = !taken.has(r.key);
    if (perPhoto && src && workspace.get(src.key)) {
      placed.current.set(r.key, src.key);
      void workspace.replace(src.key, r.file.name, file, unsaved);
    } else void workspace.add([{ name: r.file.name, file, unsaved }]).then(([p]) => p && placed.current.set(r.key, p.key));
    setKept((s) => new Set(s).add(r.key));
  };

  if (!files.length && !failed.length) return null;

  return (
    <section className="results" aria-labelledby="results-title">
      <header className="results-head">
        <h2 id="results-title">{t("Results", "Résultats")}</h2>
        {files.length ? (
          <p className="num">
            {perPhoto ? (
              <>
                {nPhotos(outcomes.length - failed.length, lang)} · {bytes(before, lang)} → <strong>{bytes(after, lang)}</strong>{" "}
                <span className={after < before ? "gain" : "loss"}>{delta(before, after, lang)}</span>
              </>
            ) : (
              t(`${files.length} file(s) · ${bytes(after, lang)}`, `${files.length} fichier(s) · ${bytes(after, lang)}`)
            )}
          </p>
        ) : null}
      </header>

      {files.length ? (
        <div className="results-actions">
          {files.length > 1 ? (
            <button type="button" className="primary" onClick={() => (downloadZip(files, `pixvault-${tool.id}.zip`), take(rows))}>
              <Icon name="zip" /> {t("Download all (ZIP)", "Tout télécharger (ZIP)")}
            </button>
          ) : (
            <button type="button" className="primary" onClick={() => (download(files[0]!), take(rows))}>
              <Icon name="download" /> {t("Download", "Télécharger")}
            </button>
          )}
          {canSaveToFolder() ? (
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                try {
                  const n = await saveToFolder(files);
                  take(rows);
                  setMessage(t(`${n} file(s) saved in the folder.`, `${n} fichier(s) enregistré(s) dans le dossier.`));
                } catch (e) {
                  if ((e as Error).name !== "AbortError") setMessage(t("Could not write to that folder.", "Impossible d'écrire dans ce dossier."));
                }
              }}
            >
              <Icon name="folder" /> {t("Save to a folder", "Enregistrer dans un dossier")}
            </button>
          ) : null}
          {canShare(files) ? (
            <button type="button" className="secondary" onClick={() => share(files).then(() => take(rows), () => {})}>
              <Icon name="share" /> {t("Share", "Partager")}
            </button>
          ) : null}
          {files.some(isPhoto) ? (
            <button type="button" className="secondary" onClick={() => rows.forEach((r) => !kept.has(r.key) && keep(r))} disabled={kept.size === files.filter(isPhoto).length}>
              <Icon name="layers" /> {perPhoto ? t("Use these versions", "Utiliser ces versions") : t("Add to your photos", "Ajouter à vos photos")}
            </button>
          ) : null}
          {/* Another try with the same photos takes a click, except where a model may have worked for minutes. */}
          <button type="button" className="link" onClick={() => (!tool.model || !atRisk || leave()) && onBack()}>
            {t("Change the settings", "Modifier les réglages")}
          </button>
        </div>
      ) : null}
      <p className="note" role="status">
        {message}
      </p>

      {!perPhoto && rows.length === 1 && rows[0]?.url ? (
        <figure className="result-hero">
          <img src={rows[0].url} alt={rows[0].file?.name ?? ""} />
        </figure>
      ) : null}

      <ul className="result-rows">
        {rows.map((r) => {
          const src = r.outcome.inputs[0];
          const inSize = perPhoto ? (src?.size ?? 0) : 0;
          const note = r.file ? noteOf(r.outcome) : undefined;
          return (
            <li key={r.key} className="result-row" data-error={r.outcome.error ? "" : undefined}>
              <div className="window window-sm">{r.url ? <img src={r.url} alt="" loading="lazy" /> : src?.thumb ? <img src={src.thumb} alt="" loading="lazy" /> : <Icon name="image" />}</div>
              <div className="result-text">
                <p className="result-name">
                  {perPhoto && src ? <span className="accession">{accession(src.no)}</span> : null} {r.file?.name ?? src?.name}
                </p>
                {r.outcome.error ? (
                  <p className="error-text">{errorText(r.outcome.error.code, r.outcome.error.message)}</p>
                ) : r.file ? (
                  <p className="label-line num">
                    {perPhoto ? (
                      <>
                        {bytes(inSize, lang)} → <strong>{bytes(r.file.bytes.length, lang)}</strong>{" "}
                        <span className={r.file.bytes.length < inSize ? "gain" : r.file.bytes.length > inSize ? "loss" : ""}>{delta(inSize, r.file.bytes.length, lang)}</span>
                      </>
                    ) : (
                      bytes(r.file.bytes.length, lang)
                    )}
                    {note ? <span className="muted"> · {t(...NOTES[note])}</span> : null}
                  </p>
                ) : null}
              </div>
              {r.file ? (
                <div className="result-buttons">
                  <button type="button" className="secondary small" onClick={() => (download(r.file!), take([r]))}>
                    <Icon name="download" size={16} /> <span className="sr-only-narrow">{t("Download", "Télécharger")}</span>
                  </button>
                  {isPhoto(r.file) ? (
                    <button type="button" className="link small" disabled={kept.has(r.key)} onClick={() => keep(r)}>
                      {kept.has(r.key) ? t("In your photos", "Dans vos photos") : perPhoto ? t("Use this version", "Utiliser cette version") : t("Add to your photos", "Ajouter à vos photos")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
