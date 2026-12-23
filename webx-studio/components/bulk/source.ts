// What a list that can have rows chosen tells the selection door, and what the door hands back. The door is "@edition/BulkActions": the
// screen says which rows it is showing and draws its own table, and whether that table gets a column of boxes, and what the person can
// then do with the rows they chose, is the edition's business. The edition that has no selection hands back BULK_OFF, so the table is
// the screen's own, with no column added.
import type { ReactNode } from "react";

/** One row of the list the screen is showing. The id is the one every call about the entry uses (its documentId). */
export type BulkRow = {
  id: string;
  title: string;
  locale?: string;
  /** the list shows it as published */
  published: boolean;
};

/** The pieces of the selection column, for the screen to place in its own table. */
export type BulkApi = {
  /** false when there is no selection: the screen draws no column */
  enabled: boolean;
  /** the header cell of the column (a `th`) */
  head: ReactNode;
  /** the cell of one row (a `td`) */
  cell: (row: BulkRow) => ReactNode;
};

/** No selection: nothing to draw. */
export const BULK_OFF: BulkApi = { enabled: false, head: null, cell: () => null };

/**
 * The page to show once the list has been read again because rows changed under it. The same page while it still has rows; when it has
 * none (rows an action changed no longer fit the filter, and they were all that was on the last page) the page before it, as far back as
 * the list now reaches, so that nobody is left on a page past the end with no pager to come back by.
 */
export const pageAfterChange = (page: number, shown: number, pageCount: number): number =>
  shown > 0 || page <= 1 ? page : Math.max(1, Math.min(page - 1, pageCount));

export type BulkActionsProps = {
  /** the content type the rows belong to */
  uid: string;
  rows: BulkRow[];
  /** the list is being read: what it holds now is about to change */
  loading: boolean;
  /** a page of its own covers the list (an entry is open for editing): what is chosen waits under it, and nothing is offered meanwhile */
  covered?: boolean;
  /** something changed on the server: the screen should read its list again */
  onChanged: () => void;
  /** the screen's list, drawn with the pieces the door hands back; the door stays mounted while the list is read again */
  children: (api: BulkApi) => ReactNode;
};
