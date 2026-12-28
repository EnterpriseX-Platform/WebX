"use client";
import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import Icon from "./Icon";
import EntryEditor from "@edition/EntryEditor";
import ExportCsv from "@edition/ExportCsv";
import BulkActions from "@edition/BulkActions";
import { pageAfterChange } from "./bulk/source";
import { useLang } from "./LangProvider";
import { useTenant } from "./TenantProvider";
import { limitsFor } from "@/lib/plans";
import { cms, CmsError } from "@/lib/cms";

type CType = { uid: string; name: string; api: string; localized?: boolean };
type Entry = Record<string, any>;
type Status = "" | "draft" | "published";

function titleOf(e: Entry): string {
  for (const k of ["title", "name", "subject", "question", "label", "ref", "displayName"]) {
    if (typeof e[k] === "string" && e[k].trim()) return e[k];
  }
  return "#" + (e.documentId ?? e.id ?? "—");
}
function fmtDate(s?: string): string {
  if (!s) return "—";
  try { return new Date(s).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); }
  catch { return "—"; }
}

/** What the list shows as published: its badge says so, and so does the choice of rows to act on. */
function isLive(e: Entry): boolean {
  return e.status === "published" || Boolean(e.publishedAt);
}

export default function ContentBrowser() {
  const { t } = useLang();
  const { currentKey, onRust, planLimits } = useTenant();
  const [types, setTypes] = useState<CType[]>([]);
  const [tenantUids, setTenantUids] = useState<Set<string>>(new Set());
  const [uid, setUid] = useState<string>("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [pageCount, setPageCount] = useState(1);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<Status>("");
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [loadingTypes, setLoadingTypes] = useState(true);
  const [loadingRows, setLoadingRows] = useState(false);
  const [editing, setEditing] = useState<{ docId: string; locale?: string } | null>(null);
  const [schemas, setSchemas] = useState<Record<string, any>>({});
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const raw = await cms.schema.listContentTypes();
        const list: CType[] = raw.map((x) => ({ uid: x.uid, name: x.name, api: x.api, localized: x.localized }));
        setTypes(list);
        const sch: Record<string, any> = {};
        raw.forEach((x) => { sch[x.uid] = x.attributes || {}; });
        setSchemas(sch);
        setTenantUids(new Set(raw.filter((x) => x.attributes?.tenant).map((x) => x.uid)));
        // A link from elsewhere (a background job's results) can pick the type
        // and open one entry: /content?type=<uid>&open=<documentId>.
        const params = new URLSearchParams(window.location.search);
        const linked = list.find((x) => x.uid === params.get("type"));
        const first = linked ?? list.find((x) => x.api === "article") ?? list[0];
        if (first) setUid(first.uid); else setErr("No content types are exposed by this backend.");
        const open = linked ? params.get("open") : null;
        if (open) setEditing({ docId: open });
      } catch (e) {
        if (e instanceof CmsError && e.status === 403) setErr(t("c.noPerm"));
        else if (e instanceof CmsError) setErr("Could not load content types (HTTP " + e.status + ").");
        else setErr("Cannot reach the backend.");
      }
      finally { setLoadingTypes(false); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switching content type/status/page fires a new fetch before the
  // previous one necessarily resolves — with no ordering guarantee between
  // requests, an older in-flight response (e.g. still-loading "Post" rows)
  // can resolve AFTER a newer one (freshly-selected "Mission Item" rows)
  // and silently overwrite it, leaving the header/sidebar showing the new
  // type while the table still shows the old type's entries. reqId guards
  // against exactly that: only the most recently STARTED request is allowed
  // to commit its result.
  const reqId = useRef(0);
  // It answers with how many rows the page holds and how many pages there are now, or null when the result was dropped or the read failed.
  const loadEntries = useCallback(async (u: string, opts: { status: Status; q: string; page: number; tenantKey: string }): Promise<{ shown: number; pageCount: number } | null> => {
    const id = ++reqId.current;
    setLoadingRows(true);
    try {
      const filter = opts.tenantKey ? [{ field: "tenant.key", op: "eq" as const, value: opts.tenantKey }] : undefined;
      const { data, total: t, pageCount: pc } = await cms.entries.list<Entry>(u, {
        page: opts.page, pageSize: 25, sort: "updatedAt:DESC",
        status: opts.status, q: opts.q.trim() || undefined, filter,
      });
      if (id !== reqId.current) return null; // a newer request has since started — discard this stale result
      setEntries(data);
      setTotal(t);
      setPageCount(pc);
      return { shown: data.length, pageCount: pc };
    } catch {
      if (id === reqId.current) setEntries([]);
      return null;
    } finally {
      if (id === reqId.current) setLoadingRows(false);
    }
  }, []);

  const tenantKey = (uid && tenantUids.has(uid) && currentKey && currentKey !== "workspace") ? currentKey : "";
  const opts = { status, q, page, tenantKey };

  useEffect(() => { setPage(1); }, [uid, status, currentKey]);
  useEffect(() => {
    if (!uid) return;
    const id = setTimeout(() => { setPage(1); loadEntries(uid, { status, q, page: 1, tenantKey }); }, q ? 350 : 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  useEffect(() => { if (uid) loadEntries(uid, { status, q, page, tenantKey }); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, status, page, currentKey, tenantUids]);

  const current = types.find((x) => x.uid === uid);
  // the rows as the selection door needs them, in the order the table shows them
  const bulkRows = useMemo(
    () => entries.map((e) => ({ id: String(e.documentId ?? e.id), title: titleOf(e), locale: typeof e.locale === "string" ? e.locale : undefined, published: isLive(e) })),
    [entries],
  );
  // After an action on several entries the list is read again. The rows it changed may have left the list (a draft that was published is
  // not in the Draft list any more), so a page that is left empty gives way to the last one that has rows, not a page past the end.
  async function reloadAfterChange() {
    const read = await loadEntries(uid, opts);
    const back = read ? pageAfterChange(opts.page, read.shown, read.pageCount) : opts.page;
    if (back !== opts.page) setPage(back);
  }

  // create a blank entry (fill required scalar fields) then open it in the editor
  async function createNew() {
    if (!uid || !current) return;
    setCreating(true); setErr("");
    const attrs = schemas[uid] || {};
    const body: Record<string, any> = {};
    for (const [k, a] of Object.entries(attrs)) {
      const at: any = a;
      if (!at?.required) continue;
      if (at.type === "string" || at.type === "text" || at.type === "uid" || at.type === "richtext") body[k] = "Untitled";
      else if (at.type === "email") body[k] = "noreply@example.com";
      else if (at.type === "integer" || at.type === "biginteger" || at.type === "float" || at.type === "decimal") body[k] = 0;
      else if (at.type === "boolean") body[k] = false;
    }
    for (const tk of ["title", "name", "subject", "question", "label"]) {
      const a: any = attrs[tk];
      if (a && (a.type === "string" || a.type === "text")) { body[tk] = "Untitled " + current.name; break; }
    }
    // tenant-scoped types: attach the selected tenant so the entry isn't orphaned.
    // A super-admin creator isn't auto-resolved to a tenant by the backend, so a
    // new entry would otherwise have no tenant and vanish from the filtered list.
    if (tenantUids.has(uid) && currentKey && currentKey !== "workspace") {
      try {
        const [{ data: tRows }, sum] = await Promise.all([
          cms.entries.list<any>("api::tenant.tenant", { pageSize: 1, filter: [{ field: "key", op: "eq", value: currentKey }] }),
          fetch("/api/strapi/api/analytics/summary?tenant=" + encodeURIComponent(currentKey)).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        const tn = tRows[0];
        // usage metering: block creation once the plan's content limit is reached (there is none where the plan limits are off)
        const limit = limitsFor(tn?.plan, planLimits).items;
        const used = sum?.contentTotal ?? 0;
        if (used >= limit) { setErr(t("c.overLimit").replace("{n}", String(limit)).replace("{plan}", String(tn?.plan || "free"))); setCreating(false); return; }
        if (tn?.id) body.tenant = tn.id;
      } catch { /* fall back to backend tenant injection */ }
    }
    try {
      const e: any = await cms.entries.create(uid, body);
      const docId = e.documentId ?? e.id;
      if (docId) { setEditing({ docId: String(docId), locale: e.locale }); loadEntries(uid, opts); }
    } catch (err) {
      if (err instanceof CmsError) setErr(t("c.createFail") + " (HTTP " + err.status + ")");
      else setErr("Cannot reach the backend.");
    }
    finally { setCreating(false); }
  }

  const SEG: { v: Status; k: string }[] = [{ v: "", k: "c.all" }, { v: "draft", k: "c.draft" }, { v: "published", k: "c.published" }];

  return (
    <>
      <div className="vh">
        <div>
          <h1>{t("c.title")}</h1>
          <p>{current ? current.name + (total != null ? " · " + total + " " + t("c.entries") : "") : t("c.browse")}</p>
        </div>
        <div className="vh-act">
          <button className="btn btn--g" onClick={() => uid && loadEntries(uid, opts)}>{t("c.refresh")}</button>
          <ExportCsv
            disabled={!uid || loadingRows || entries.length === 0}
            source={{
              kind: "content", uid, label: current?.name ?? "",
              query: { sort: "updatedAt:DESC", status, q: q.trim() || undefined, filter: tenantKey ? [{ field: "tenant.key", op: "eq", value: tenantKey }] : undefined },
            }}
          />
          <button className="btn btn--p" onClick={createNew} disabled={!uid || creating}><Icon name="plus" />{creating ? t("c.creating") : t("c.new")}</button>
        </div>
      </div>

      {err && (
        <div className="panel"><span className="badge b-warn"><span className="dot" />!</span><span className="muted" style={{ marginLeft: 10 }}>{err}</span></div>
      )}

      {!err && (
        <div className="cgrid">
          <aside className="ctypes">
            {loadingTypes && <div className="muted" style={{ padding: 12 }}>{t("c.loadingTypes")}</div>}
            {types.map((x) => (
              <button key={x.uid} className={"ctype" + (x.uid === uid ? " on" : "")} onClick={() => setUid(x.uid)}>
                <Icon name="doc" /><span>{x.name}</span>
              </button>
            ))}
          </aside>

          <div>
            <div className="cbar">
              <div className="seg">
                {SEG.map((s) => (
                  <button key={s.v} className={status === s.v ? "on" : ""} onClick={() => setStatus(s.v)}>{t(s.k)}</button>
                ))}
              </div>
              <div className="cinput">
                <Icon name="search" />
                <input value={q} placeholder={t("c.searchPh")} onChange={(e) => setQ(e.target.value)} />
              </div>
            </div>

            <BulkActions uid={uid} rows={bulkRows} loading={loadingRows} covered={Boolean(editing && current)} onChanged={reloadAfterChange}>
              {(bulk) => (
                <div className="panel" style={{ padding: "8px 0", minHeight: 200 }}>
                  {loadingRows && <div className="muted" style={{ padding: 20 }}>{t("c.loadingRows")}</div>}
                  {!loadingRows && entries.length === 0 && <div className="muted" style={{ padding: 24, textAlign: "center" }}>{t("c.noEntries")}</div>}
                  {!loadingRows && entries.length > 0 && (
                    <>
                      <table className="tbl">
                        <thead><tr>{bulk.head}<th>{t("c.colTitle")}</th><th>{t("c.colStatus")}</th><th>{t("c.colLocale")}</th><th>{t("c.colUpdated")}</th></tr></thead>
                        <tbody>
                          {entries.map((e, i) => (
                            <tr className="row" key={e.documentId ?? e.id}
                              onClick={() => setEditing({ docId: String(e.documentId ?? e.id), locale: e.locale })}>
                              {bulk.cell(bulkRows[i])}
                              <td><b>{titleOf(e)}</b></td>
                              <td>{isLive(e)
                                ? <span className="badge b-ok"><span className="dot" />{t("c.published")}</span>
                                : <span className="badge b-mut"><span className="dot" />{t("c.draft")}</span>}</td>
                              <td className="mono" style={{ fontSize: 12 }}>{e.locale ?? "—"}</td>
                              <td className="nowrap">{fmtDate(e.updatedAt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {pageCount > 1 && (
                        <div className="pager">
                          <span className="pinfo">{t("c.page")} {page} / {pageCount}</span>
                          <button disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>{t("c.prev")}</button>
                          <button disabled={page >= pageCount} onClick={() => setPage((p) => Math.min(pageCount, p + 1))}>{t("c.next")}</button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </BulkActions>
          </div>
        </div>
      )}

      <div className="notice"><Icon name="shield" /> {t(onRust ? "c.bffnoteRust" : "c.bffnote")}</div>

      {editing && current && (
        <EntryEditor
          uid={current.uid} docId={editing.docId} locale={editing.locale} typeName={current.name}
          mediaKeys={Object.entries(schemas[current.uid] || {}).filter(([, a]: any) => a?.type === "media" && a?.multiple !== true).map(([k]) => k)}
          declaresTenantKey={Boolean(schemas[current.uid]?.tenantKey)}
          attributes={schemas[current.uid]}
          localized={current.localized} onLocale={(l) => setEditing({ docId: editing.docId, locale: l })}
          onClose={() => setEditing(null)} onSaved={() => loadEntries(current.uid, opts)}
        />
      )}
    </>
  );
}
