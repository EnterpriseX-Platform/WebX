"use client";
// One background job: its state and controls, checklist, results and activity. What it does (reading the job, polling its events,
// the controls) is in useJobDetail.ts; this file draws it.
import Link from "next/link";
import type { PlanItem } from "@/lib/agent/types";
import Icon from "../../Icon";
import { useLang } from "../../LangProvider";
import { fmtTime, fmtWhen, StatusPill, type JobEventView, type JobRow } from "./common";
import { jobResults, jobStatRows, useJobDetail, useTimelineRows, type T } from "./useJobDetail";

export default function JobDetail({ id }: { id: string }) {
  const { t, lang } = useLang();
  const {
    job, events, err, busy, answer, setAnswer, control, plan, question, why, detail, canPause, canResume, canCancel, pending,
  } = useJobDetail(id, { confirmCancel: () => window.confirm(t("aj.cancelConfirm")) });

  if (!job) {
    return (
      <div className="agj" data-testid="agent-job-detail">
        <BackLink t={t} />
        <section className="panel">
          {err ? <p className="agj-err" role="alert">{err}</p> : <p className="agj-note">{t("aj.loading")}</p>}
        </section>
      </div>
    );
  }

  return (
    <div className="agj" data-testid="agent-job-detail">
      <BackLink t={t} />

      <section className="panel agj-head">
        <div className="agj-head-t">
          <h2>{job.title || t("aj.untitled")}</h2>
          <div className="agj-meta">
            <span>{t("aj.t_" + (job.template || "custom"))}</span>
            <span className="mono">{job.ownerEmail}</span>
            <span>{t("aj.created")} {fmtWhen(job.createdAt, lang)}</span>
          </div>
        </div>
        <div className="agj-actions">
          <StatusPill job={job} t={t} />
          {canPause && <button type="button" className="btn btn--g btn-sm" onClick={() => control("pause")} disabled={busy !== ""} data-testid="agent-job-pause">{t("aj.pause")}</button>}
          {canResume && <button type="button" className="btn btn--p btn-sm" onClick={() => control("resume")} disabled={busy !== ""} data-testid="agent-job-resume">{t("aj.resume")}</button>}
          {canCancel && <button type="button" className="btn btn--g btn-sm agj-danger" onClick={() => control("cancel")} disabled={busy !== ""} data-testid="agent-job-cancel">{t("aj.cancel")}</button>}
        </div>
      </section>

      {pending && <p className="agj-note">{t(pending)}</p>}
      {why && (
        <p className="agj-banner warn" data-testid="agent-job-why">
          {t(why)}
          {detail && <small>{detail}</small>}
        </p>
      )}
      {job.runState === "failed" && job.lastError && <p className="agj-banner bad" role="alert">{job.lastError}</p>}
      {err && <p className="agj-err" role="alert">{err}</p>}

      {question && (
        <section className="agj-q" data-testid="agent-job-question">
          <div className="ag-q-h"><Icon name="msg" />{t("ag.question")}</div>
          <p>{question.question}</p>
          {question.options.length > 0 && (
            <div className="ag-q-opts">
              {question.options.map((o) => (
                <button key={o} type="button" className="btn btn--g btn-sm" onClick={() => control("answer", o)} disabled={busy !== ""}>{o}</button>
              ))}
            </div>
          )}
          <form className="agj-q-row" onSubmit={(e) => { e.preventDefault(); if (answer.trim()) void control("answer", answer.trim()); }}>
            <input className="agj-in" value={answer} maxLength={2000} placeholder={t("aj.answerPh")} aria-label={t("aj.answerPh")} onChange={(e) => setAnswer(e.target.value)} />
            <button type="submit" className="btn btn--p btn-sm" disabled={busy !== "" || !answer.trim()}>{t("aj.answer")}</button>
          </form>
        </section>
      )}

      <div className="agj-detail">
        <div className="agj-main">
          {plan && plan.length > 0 && <Checklist items={plan} t={t} />}
          <Results job={job} t={t} />
          <section className="panel">
            <div className="panel-h"><h3>{t("aj.timeline")}</h3></div>
            <Timeline events={events} t={t} lang={lang} />
          </section>
        </div>
        <aside className="panel agj-side">
          <Stats job={job} t={t} lang={lang} />
        </aside>
      </div>
    </div>
  );
}

function BackLink({ t }: { t: T }) {
  return <Link href="/agent/jobs" className="agj-back"><span aria-hidden="true">←</span>{t("aj.back")}</Link>;
}

function Checklist({ items, t }: { items: PlanItem[]; t: T }) {
  const done = items.filter((i) => i.status === "done").length;
  return (
    <section className="ag-plan agj-plan" data-testid="agent-job-plan">
      <div className="ag-plan-h"><Icon name="check" />{t("ag.plan")}<span className="ag-plan-n">{done}/{items.length}</span></div>
      <div className="ag-plan-bar"><i style={{ width: Math.round((done / items.length) * 100) + "%" }} /></div>
      <ol>
        {items.map((i) => (
          <li key={i.id} className={"ag-plan-i " + i.status} data-status={i.status}>
            <span className="ag-plan-st" aria-hidden="true" />
            <span className="ag-plan-t">
              {i.title}
              <span className="agj-sr"> ({t("ag.planStatus_" + i.status)})</span>
              {i.note ? <small>{i.note}</small> : null}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function EntryLink({ uid, id, t }: { uid: string; id: string; t: T }) {
  return (
    <Link className="btn btn--g btn-sm" href={`/content?type=${encodeURIComponent(uid)}&open=${encodeURIComponent(id)}`}>{t("aj.open")}</Link>
  );
}

function Results({ job, t }: { job: JobRow; t: T }) {
  const res = jobResults(job);
  if (!res) return null;
  const { finalText, items, applied, withFindings } = res;

  return (
    <section className="panel" data-testid="agent-job-results">
      <div className="panel-h"><h3>{t("aj.results")}</h3></div>
      {finalText && <div className="agj-report">{finalText}</div>}

      {job.template === "audit_all" && items.length > 0 && (
        withFindings.length === 0 ? <p className="agj-note">{t("aj.noFindings")}</p> : (
          <table className="tbl agj-tbl">
            <thead><tr><th>{t("aj.entry")}</th><th>{t("aj.findings")}</th><th /></tr></thead>
            <tbody>
              {withFindings.map((x) => (
                <tr key={x.uid + " " + x.id}>
                  <td><b>{x.title || x.id}</b></td>
                  <td>
                    <ul className="agj-findings">
                      {x.findings.map((f: any, k: number) => (
                        <li key={k}><span className={"agj-sev " + f.severity}>{f.severity}</span> {f.message}</li>
                      ))}
                    </ul>
                  </td>
                  <td><EntryLink uid={x.uid} id={x.id} t={t} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      )}

      {job.template === "bulk_translate" && items.length > 0 && (
        <table className="tbl agj-tbl">
          <thead><tr><th>{t("aj.entry")}</th><th>{t("aj.outcome")}</th><th /></tr></thead>
          <tbody>
            {items.map((x) => (
              <tr key={x.uid + " " + x.id}>
                <td><b>{x.title || x.id}</b></td>
                <td className={x.ok || x.skipped ? "" : "agj-bad"}>{x.summary}</td>
                <td><EntryLink uid={x.uid} id={x.id} t={t} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {applied.length > 0 && (
        <>
          <div className="agw-side-h agj-sub">{t("aj.written")} · {applied.length}</div>
          <ul className="agj-written" data-testid="agent-job-written">
            {applied.map((a) => (
              <li key={a.uid + " " + a.id}>
                <span className="mono">{a.uid.replace(/^(api::|wp:)/, "")}</span>
                <span className="mono agj-cell-sm">{a.id}</span>
                <EntryLink uid={a.uid} id={a.id} t={t} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Timeline({ events, t, lang }: { events: JobEventView[]; t: T; lang: string }) {
  const rows = useTimelineRows(events, t);
  if (!rows.length) return <p className="agj-note">{t("aj.noEvents")}</p>;
  return (
    <ol className="agj-tl" data-testid="agent-job-timeline">
      {rows.map((r) => (
        <li key={r.seq} className={"agj-ev " + r.tone}>
          <time dateTime={r.at}>{fmtTime(r.at, lang)}</time>
          <span className="agj-ev-dot" aria-hidden="true" />
          <span className="agj-ev-tx">{r.label && <code>{r.label}</code>}{r.label ? " " : ""}{r.text}</span>
        </li>
      ))}
    </ol>
  );
}

function Stats({ job, t, lang }: { job: JobRow; t: T; lang: string }) {
  const rows = jobStatRows(job, t, lang);
  return (
    <>
      <div className="agw-side-h">{t("aj.stats")}</div>
      <dl className="agj-dl">
        {rows.map(([k, v]) => (
          <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
        ))}
      </dl>
    </>
  );
}
