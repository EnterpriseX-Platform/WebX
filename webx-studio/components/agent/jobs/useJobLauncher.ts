"use client";
// What starting a background job does, apart from how it is drawn: the template, its fields, the preview and the start. Studio's launcher
// (TemplateLauncher.tsx) draws it inside the Jobs tab, and a page of its own for starting a job can draw the same thing another way, so a
// job starts the same whichever one is on screen. Bulk templates have to be previewed first; that preview is the confirmation.
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { AgentLevel } from "@/lib/agent/types";
import { useLang } from "../../LangProvider";
import { useAgent } from "../AgentProvider";
import { announceJobsChanged, readError } from "./common";
import {
  defaultMax, emptyFields, fieldsReady, launchTemplate, paramsFor, startFields, useJobContentTypes,
  type FieldValues, type TemplateKey,
} from "./TemplateFields";

export type Preview = {
  template: TemplateKey; title: string; requiredLevel: AgentLevel; count: number;
  /** `tokenBudget`: the most AI tokens one job may use on this plan; null where a job has no such budget (the plan limits are off) */
  items: { title: string; detail?: string }[]; estimatedTokens: number | null; tokenBudget: number | null;
};

/** `asked` is a template an address names, if any: the page opens with it chosen when the workspace's autonomy level allows it. */
export function useJobLauncher(asked?: string) {
  const { t, lang } = useLang();
  const agent = useAgent();
  const router = useRouter();
  const level = agent.policy?.level ?? "off";
  const types = useJobContentTypes();

  const [key, setKey] = useState<TemplateKey | "">(() => launchTemplate(asked, level));
  const [values, setValues] = useState<FieldValues>(() => startFields(launchTemplate(asked, level)));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<"" | "preview" | "start">("");
  const [err, setErr] = useState("");

  const params = useMemo(() => paramsFor(key, values, "start"), [key, values]);

  // Any change makes an earlier preview stale.
  useEffect(() => {
    setPreview(null);
    setErr("");
  }, [params]);

  const ready = fieldsReady(key, values);
  const needsPreview = key !== "" && key !== "custom";
  const previewEmpty = Boolean(preview && preview.template !== "bulk_create" && !preview.count);

  function choose(k: TemplateKey | "") {
    setKey(k);
    if (k) setValues((v) => ({ ...v, max: defaultMax(k) }));
  }

  async function post(path: string) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ template: key, params, lang }) });
    if (!r.ok) throw new Error(await readError(r, t("aj.error")));
    return r.json();
  }

  async function runPreview() {
    setBusy("preview");
    setErr("");
    try {
      setPreview(await post("/api/agent/jobs/preview"));
    } catch (e: any) {
      setErr(e?.message || t("aj.error"));
    } finally {
      setBusy("");
    }
  }

  async function start() {
    setBusy("start");
    setErr("");
    try {
      const job = await post("/api/agent/jobs");
      announceJobsChanged();
      router.push("/agent/jobs/" + encodeURIComponent(job.documentId));
    } catch (e: any) {
      setErr(e?.message || t("aj.error"));
      setBusy("");
    }
  }

  return { t, lang, level, types, key, values, setValues, preview, busy, err, ready, needsPreview, previewEmpty, choose, runPreview, start };
}
