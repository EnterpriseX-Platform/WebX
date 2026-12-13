// What a screen that can export its list tells the export button. The button is a door ("@edition/ExportCsv"): the screen only
// says which list it is showing, and whether there is a button, and what it does, is the edition's business.
import type { EntryQuery } from "@/lib/cms/types";

/** The audit log's content type, as the engine and the control plane both name it (governance.ts uses the same name). */
export const AUDIT_LOG_UID = "api::audit-log.audit-log";

/** The list a screen is showing, so that the same list can be read in full: its content type, its own query without a page, and a name. */
export type ExportSource = {
  kind: "audit" | "content";
  uid: string;
  /** the screen's query as it asks for the list: sort, status, search words, filters; no page and no page size */
  query: Omit<EntryQuery, "page" | "pageSize">;
  /** the content type's name as the screen shows it; empty for the audit log */
  label: string;
};

export type ExportCsvProps = {
  source: ExportSource;
  /** the screen has no list to export just now: it is still loading, it failed, or it is empty */
  disabled?: boolean;
};
