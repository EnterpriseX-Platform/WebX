// Who approves a review: someone other than the person who submitted it. Pure rules, shared by
// the server (lib/cms/governance.ts, which applies them to every review write) and the board (which names the refusal); tested in
// tests/review-own-approval.test.ts.
//
// `requestedBy` is the person who submitted the review's current round: the server sets it from the session when the review is filed and
// again whenever someone moves it into "in_review" (an entry's editor resubmits its one review row for each round), and never takes it
// from a request. Whoever submitted a round does not approve it. One person alone can therefore never approve what they submitted; it
// takes a second person's submission or approval. Studio's own AI translate files its draft under its own name, and an importer
// files its cards through webx-control, so a person approves those like anyone's. Reviews are optional: an entry nobody submits for review
// is published by anyone with the right to publish, and a person can delete their own open review; the rule is about approvals, not that.

/** The stages that let an entry out: approved, and published without having been approved. */
export const APPROVING_STAGES = new Set(["approved", "published"]);

/** What the server answers when a person approves the round they submitted; the board matches it to say so in the person's language. */
export const OWN_APPROVAL_MESSAGE = "You submitted this round of the review, so someone else approves it.";
export const CREATED_APPROVED_MESSAGE = "A review starts in review: someone else approves it.";
export const TARGET_CHANGE_MESSAGE = "A review's entry cannot be changed: file a new review for the other entry.";

/** A deployment with a single editor turns the rule off (WEBX_ALLOW_SELF_APPROVAL=1). */
export const selfApprovalAllowed = (env: Record<string, string | undefined> = process.env) => env.WEBX_ALLOW_SELF_APPROVAL === "1";

const who = (v: unknown) => String(v ?? "").trim().toLowerCase();

/** Moving a stored review into an approving stage, by the person who submitted its current round. Publishing a round someone else
 *  approved, asking for changes and reopening are not refused. */
export function ownApprovalRefused(stored: { stage?: unknown; requestedBy?: unknown } | null, next: { stage?: unknown }, email: string | null | undefined, allow = selfApprovalAllowed()): boolean {
  if (allow || !stored || typeof next.stage !== "string" || !APPROVING_STAGES.has(next.stage) || next.stage === stored.stage) return false;
  if (next.stage === "published" && stored.stage === "approved") return false;
  return !!who(email) && who(stored.requestedBy) === who(email);
}

/** A review filed as already approved or published would approve itself. */
export function createdApprovedRefused(data: { stage?: unknown }, allow = selfApprovalAllowed()): boolean {
  return !allow && typeof data.stage === "string" && APPROVING_STAGES.has(data.stage);
}

/** Does a write point a stored review at another entry? An approved review pointed elsewhere would let that entry out unreviewed, and an
 *  open one pointed elsewhere would let its own entry out, so a review names one entry for good. */
export function targetChanged(stored: { contentType?: unknown; documentRef?: unknown } | null, data: Record<string, unknown>): boolean {
  if (!stored) return false;
  return ("contentType" in data && data.contentType !== stored.contentType) || ("documentRef" in data && data.documentRef !== stored.documentRef);
}
