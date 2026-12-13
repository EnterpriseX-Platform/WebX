"use client";
// What one background job's page does, apart from how it looks: it reads the job and its events, and sends the controls. Polls
// /api/agent/jobs/:id/events?after=<seq> every 2s while the job is queued or running, every 10s while paused, and stops once it
// ends. Studio's own page (JobDetail.tsx) draws it, and another page can draw the same job another way.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentLevel } from "@/lib/agent/types";
import { useLang } from "../../LangProvider";
import { LEVEL_KEY } from "../shared";
import {
  announceJobsChanged, fill, fmtNum, fmtWhen, isActiveJob, isFinishedJob, readError,
  type JobEventView, type JobRow,
} from "./common";

export type T = (k: string) => string;
export type Action = "pause" | "resume" | "cancel" | "answer";

const MAX_EVENTS = 400;
const WHY = new Set(["owner_revoked", "policy_changed", "plan", "stuck_crash", "user", "partial_budget", "partial_stuck", "incomplete"]);

/** The words that say why a job is paused or ended short, or null. */
export function whyKey(j: JobRow): string | null {
  const k = j.runState === "paused" && j.stateReason !== "needs_input" ? j.stateReason : j.runState === "done" && j.outcome !== "completed" ? j.outcome : null;
  return k && WHY.has(k) ? "aj.why_" + k : null;
}

/**
 * `confirmCancel` asks the person before a job is cancelled and answers whether to go on; a page that asks in its own way leaves
 * it out and calls `control("cancel")` only once they have said yes.
 */
export function useJobDetail(id: string, opts: { confirmCancel?: () => boolean } = {}) {
  const { t } = useLang();
  const [job, setJob] = useState<JobRow | null>(null);
  const [events, setEvents] = useState<JobEventView[]>([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<Action | "">("");
  const [answer, setAnswer] = useState("");
  const after = useRef(0);

  useEffect(() => {
    after.current = 0;
    setEvents([]);
    setJob(null);
  }, [id]);

  const poll = useCallback(async () => {
    try {
      const r = await fetch(`/api/agent/jobs/${encodeURIComponent(id)}/events?after=${after.current}`, { cache: "no-store" });
      if (!r.ok) throw new Error(await readError(r, t("aj.error")));
      const j = await r.json();
      const fresh: JobEventView[] = Array.isArray(j.events) ? j.events.filter((e: JobEventView) => Number(e.seq) > after.current) : [];
      if (fresh.length) {
        after.current = Math.max(after.current, ...fresh.map((e) => Number(e.seq) || 0));
        setEvents((prev) => [...prev, ...fresh].slice(-MAX_EVENTS));
      }
      setJob(j.job);
      setErr("");
    } catch (e: any) {
      setErr(e?.message || t("aj.error"));
    }
  }, [id, t]);

  const finished = job ? isFinishedJob(job) : false;
  const running = job ? isActiveJob(job) : true;
  useEffect(() => {
    void poll();
    if (finished) return;
    const timer = setInterval(() => {
      if (!document.hidden) void poll();
    }, running ? 2_000 : 10_000);
    return () => clearInterval(timer);
  }, [poll, finished, running]);

  async function control(action: Action, text?: string) {
    if (action === "cancel" && opts.confirmCancel && !opts.confirmCancel()) return;
    setBusy(action);
    setErr("");
    try {
      const r = await fetch(`/api/agent/jobs/${encodeURIComponent(id)}/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(text ? { answer: text } : {}),
      });
      if (!r.ok) throw new Error(await readError(r, t("aj.error")));
      if (action === "answer") setAnswer("");
      announceJobsChanged();
      await poll();
    } catch (e: any) {
      setErr(e?.message || t("aj.error"));
    } finally {
      setBusy("");
    }
  }

  const plan = job?.progress?.plan ?? null;
  const question = job && job.runState === "paused" && job.stateReason === "needs_input" ? job.progress?.question ?? null : null;
  const why = job ? whyKey(job) : null;
  const detail = job && job.runState === "done" && job.stateReason ? job.stateReason : "";
  const canPause = job ? isActiveJob(job) && !job.pauseRequestedAt && !job.cancelRequestedAt : false;
  const canResume = job ? job.runState === "paused" && job.stateReason !== "needs_input" : false;
  const canCancel = job ? !finished && !job.cancelRequestedAt : false;
  const pending = job && !finished && job.runState !== "paused" && (job.cancelRequestedAt ? "aj.cancelling" : job.pauseRequestedAt ? "aj.pausing" : "");

  return { job, events, err, busy, answer, setAnswer, control, finished, plan, question, why, detail, canPause, canResume, canCancel, pending };
}

export type Row = { seq: number; at: string; tone: "" | "ok" | "bad" | "note" | "text"; label?: string; text: string };

function describe(e: JobEventView, names: Map<string, string>, t: T): Row | null {
  const base = { seq: e.seq, at: e.at };
  switch (e.type) {
    case "tool_result": return { ...base, tone: e.ok ? "ok" : "bad", label: names.get(e.id), text: String(e.summary ?? "") };
    case "text": return e.content ? { ...base, tone: "text", text: String(e.content) } : null;
    case "plan": return { ...base, tone: "note", text: fill(t("aj.ev_plan"), { n: Array.isArray(e.items) ? e.items.length : 0 }) };
    case "plan_item":
      return { ...base, tone: e.status === "done" ? "ok" : e.status === "blocked" ? "bad" : "", text: `${e.id}: ${t("ag.planStatus_" + e.status)}${e.note ? ` (${e.note})` : ""}` };
    case "verification": return { ...base, tone: e.ok ? "ok" : "note", text: fill(t("aj.ev_verify"), { r: String(e.report ?? "") }) };
    case "question": return { ...base, tone: "note", text: fill(t("aj.ev_question"), { q: String(e.question ?? "") }) };
    case "retry": return { ...base, tone: "note", text: t("aj.ev_retry") };
    case "compaction": return { ...base, tone: "", text: t("aj.ev_compaction") };
    case "stopped": return { ...base, tone: "note", text: fill(t("aj.ev_stopped"), { r: String(e.message || e.reason || "") }) };
    case "error": return { ...base, tone: "bad", text: String(e.message ?? "") };
    default: return null;
  }
}

/** The job's activity as rows to show: what the agent did, in order, in words. */
export function useTimelineRows(events: JobEventView[], t: T): Row[] {
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const e of events) if (e.type === "tool_call" && e.id) names.set(e.id, e.name);
    return events.map((e) => describe(e, names, t)).filter((r): r is Row => r !== null);
  }, [events, t]);
}

export type JobResults = { finalText: any; items: any[]; applied: { uid: string; id: string }[]; withFindings: any[] };

/** What a job produced, or null when it has produced nothing to show. */
export function jobResults(job: JobRow): JobResults | null {
  const r = job.result;
  if (!r) return null;
  const items: any[] = Array.isArray(r.items) ? r.items : [];
  const applied: { uid: string; id: string }[] = Array.isArray(r.applied) ? r.applied : [];
  const withFindings = items.filter((x) => Array.isArray(x.findings) && x.findings.length);
  if (!r.finalText && !items.length && !applied.length) return null;
  return { finalText: r.finalText, items, applied, withFindings };
}

/** The job's numbers and times as label and value, for its Details. */
export function jobStatRows(job: JobRow, t: T, lang: string): [string, string][] {
  const p = job.progress;
  const rows: [string, string][] = [
    [t("aj.tokens"), job.budget?.maxTokens ? `${fmtNum(job.tokensUsed, lang)} / ${fmtNum(job.budget.maxTokens, lang)}` : fmtNum(job.tokensUsed, lang)],
  ];
  if (p?.turns) rows.push([t("aj.turns"), fmtNum(p.turns, lang)]);
  if (p?.toolCalls) rows.push([t("aj.toolCalls"), fmtNum(p.toolCalls, lang)]);
  if (typeof p?.total === "number") rows.push([t("aj.items"), `${fmtNum(p.done, lang)} / ${fmtNum(p.total, lang)}`]);
  if (job.requiredLevel) rows.push([t("aj.level"), t(LEVEL_KEY[job.requiredLevel as AgentLevel] ?? job.requiredLevel)]);
  if (job.startedAt) rows.push([t("aj.started"), fmtWhen(job.startedAt, lang)]);
  if (job.finishedAt) rows.push([t("aj.finished"), fmtWhen(job.finishedAt, lang)]);
  return rows;
}
