// The line under a job's preview that says how many AI tokens it is expected to use, apart from how it is drawn (the two launchers,
// Studio's own and the Enterprise page, share it). A plan gives a job a token budget; where the plan limits are off
// (WEBX_PLAN_LIMITS, lib/plans.ts) a job has none, and the preview's `tokenBudget` is null.
export type Estimate = { estimatedTokens: number | null; tokenBudget: number | null };

/** Whether the estimate is more than the job's own budget. A job with no budget is never over it. */
export const overBudget = (p: Estimate): boolean => p.estimatedTokens !== null && p.tokenBudget !== null && p.estimatedTokens > p.tokenBudget;

/** The words for that line (lib/i18n.ts): within the budget, over it, or, for a job with no budget, only the estimate. */
export const estimateWords = (p: Estimate): "aj.estimate" | "aj.estimateOver" | "aj.estimateFree" =>
  p.tokenBudget === null ? "aj.estimateFree" : overBudget(p) ? "aj.estimateOver" : "aj.estimate";
