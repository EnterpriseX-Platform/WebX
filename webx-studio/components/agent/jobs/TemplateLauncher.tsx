"use client";
// Starting a background job from a template (lib/agent/jobs/templates.ts):
// pick a template, fill in its form, preview what it will do, then start it.
// Bulk templates must be previewed first; that preview is the confirmation.
// What it does is in useJobLauncher.ts; this file draws it.
import { fill, fmtNum } from "./common";
import { TemplateFields, TemplatePicker } from "./TemplateFields";
import { useJobLauncher } from "./useJobLauncher";

export default function TemplateLauncher() {
  const { t, lang, level, types, key, values, setValues, preview, busy, err, ready, needsPreview, previewEmpty, choose, runPreview, start } = useJobLauncher();

  return (
    <div className="agj-launch">
      <TemplatePicker value={key} onChange={choose} level={level} label={t("aj.new")} t={t} />

      {key && (
        <div className="agj-form" data-testid="agent-job-form">
          <TemplateFields template={key} values={values} onChange={setValues} types={types} level={level} mode="start" t={t} />

          {preview && (
            <div className="agj-prev full" data-testid="agent-job-preview" aria-live="polite">
              <div className="agj-prev-h">
                {preview.template === "bulk_create"
                  ? fill(t("aj.previewDrafts"), { n: preview.count })
                  : preview.count ? fill(t("aj.previewItems"), { n: preview.count }) : t("aj.previewNone")}
              </div>
              {preview.items.length > 0 && (
                <ul>
                  {preview.items.map((it, i) => (
                    <li key={i}>{it.title}{it.detail ? <small> · {it.detail}</small> : null}</li>
                  ))}
                  {preview.count > preview.items.length && <li className="agj-note">{fill(t("aj.previewMore"), { n: preview.count - preview.items.length })}</li>}
                </ul>
              )}
              {preview.estimatedTokens !== null && preview.count > 0 && (
                <div className={"agj-note" + (preview.estimatedTokens > preview.tokenBudget ? " warn" : "")}>
                  {preview.estimatedTokens === 0
                    ? t("aj.noAiTokens")
                    : fill(t(preview.estimatedTokens > preview.tokenBudget ? "aj.estimateOver" : "aj.estimate"), {
                        n: fmtNum(preview.estimatedTokens, lang), b: fmtNum(preview.tokenBudget, lang),
                      })}
                </div>
              )}
            </div>
          )}

          <div className="agj-actions full">
            {err ? <span className="agj-err" role="alert">{err}</span> : needsPreview && !preview ? <span className="agj-note">{t("aj.previewFirst")}</span> : null}
            {needsPreview && (
              <button type="button" className="btn btn--g btn-sm" onClick={runPreview} disabled={!ready || busy !== ""} data-testid="agent-job-preview-btn">
                {t("aj.preview")}
              </button>
            )}
            <button type="button" className="btn btn--p btn-sm" onClick={start}
              disabled={!ready || busy !== "" || (needsPreview && (!preview || previewEmpty))} data-testid="agent-job-start">
              {t("aj.start")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
