/* The platform's own record types.
 *
 * The hook of src/index.ts scopes the types that hold a workspace's content (its SCOPED set): a person's session reads and writes the
 * rows of its own workspace there, and nothing else. The types below are not content. They are the records the platform keeps about
 * its workspaces and its people (the workspaces themselves, the field policies and custom roles that hold a workspace's people, the
 * audit trail, the sign-in records, the agent's queue, the search index, the page versions and templates, the payment ledger and the
 * A/B counters). Studio's server writes them with the platform's own account, never with a person's, except the A/B counters, which the
 * public site's visitors make.
 *
 * What a person's own session (an engine account that is neither a service account nor a Super Admin) may do with them is decided
 * here, one answer for each type:
 *   - it changes none of them: no create, update, delete, publish, unpublish, clone or discard;
 *   - it reads the rows of its own workspace, of a type that has a workspace and that is not `withheld`, and nothing else;
 *   - it reads nothing of a `withheld` type (a secret, one person's own words, or rows that no workspace holds).
 * The shared account and a Super Admin are not held by this, and a workspace's own service account is refused every one of them (the
 * hook). A type of this engine that has no answer here is refused to a person's own session altogether, and tests/platform-type-answers.test.ts
 * fails until one is written.
 *
 * `writtenBy` says who makes a row, as Studio and the engines make them today: it is what the answers were checked against.
 */

/** Who makes the rows of a type:
 *  - `studio`: Studio's server, with the shared account (lib/cms/governance.ts keeps these calls to it);
 *  - `control`: webx-control, which holds the rows once the operator says so (WEBX_CONTROL_OWNS, WEBX_CONTROL_HOLDS);
 *  - `engine`: this engine's own code, with the query engine and no request of a person's;
 *  - `public`: a visitor's own request to a public route of this engine;
 *  - `internal`: the engine's internal routes, which Studio's job runner calls with the shared secret. */
export type Writer = 'studio' | 'control' | 'engine' | 'public' | 'internal';

export type PlatformType = {
  /** How a row says whose it is: a `tenantKey` string, `key` (the type is the workspaces' own records: a row is its workspace's by its key), or `none`. */
  workspace: 'tenantKey' | 'key' | 'none';
  /** Nothing of the type is read from a person's own session: it holds a secret, one person's own words, or rows no workspace holds. */
  withheld: boolean;
  writtenBy: Writer[];
  /** What the rows are, and why the answer is the one it is. */
  note: string;
};

export const PLATFORM_TYPES: Record<string, PlatformType> = {
  'api::tenant.tenant': {
    workspace: 'key', withheld: true, writtenBy: ['studio', 'control'],
    note: "the workspaces' own records: who is on each roster, its brand, its plan, the payment provider's ids and the sealed secret of its sign-in provider",
  },
  'api::field-policy.field-policy': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['studio', 'control'],
    note: "which fields a role may not write, for a workspace's people (a row with no workspace is the platform's, and is not read from a person's session)",
  },
  'api::custom-role.custom-role': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['studio'],
    note: "the roles a workspace made for its own people and what each may do",
  },
  'api::audit-log.audit-log': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['engine', 'studio', 'control'],
    note: "the trail of what was written, and by whom; the engine adds a row for every write made in a session of the admin panel",
  },
  'api::page-template.page-template': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['studio', 'control'],
    note: "a workspace's saved sets of page blocks",
  },
  'api::page-version.page-version': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['studio', 'control'],
    note: "the earlier states of a page, kept for its undo",
  },
  'api::doc-embedding.doc-embedding': {
    workspace: 'tenantKey', withheld: false, writtenBy: ['studio'],
    note: "the search index: the text of a workspace's entries and its vector; Studio writes and reads it with the shared account",
  },
  'api::agent-thread.agent-thread': {
    workspace: 'tenantKey', withheld: true, writtenBy: ['studio', 'control'],
    note: "one person's conversation with the agent: Studio reads it for its owner",
  },
  'api::agent-job.agent-job': {
    workspace: 'tenantKey', withheld: true, writtenBy: ['studio', 'internal', 'control'],
    note: "the agent's queue: one person's goal, its parameters, checkpoints and results",
  },
  'api::agent-schedule.agent-schedule': {
    workspace: 'tenantKey', withheld: true, writtenBy: ['studio', 'internal', 'control'],
    note: "a person's recurring agent jobs",
  },
  'api::mfa-enrollment.mfa-enrollment': {
    workspace: 'none', withheld: true, writtenBy: ['studio'],
    note: "a second-factor secret and the hashes of the recovery codes, one row for each account",
  },
  'api::sso-credential.sso-credential': {
    workspace: 'tenantKey', withheld: true, writtenBy: ['studio'],
    note: "the sealed password of an account that signs in through a workspace's single sign-on provider",
  },
  'api::stripe-webhook-event.stripe-webhook-event': {
    workspace: 'none', withheld: true, writtenBy: ['studio'],
    note: "the payment provider's events already handled: the platform's own ledger, with no workspace in it",
  },
  'api::ab-event.ab-event': {
    workspace: 'none', withheld: true, writtenBy: ['public'],
    note: "a view or a conversion of an A/B test's variant, made by a visitor of the public site; a row names a page and no workspace, and Studio reads the counts of a page its caller may read",
  },
};

/** The actions of the document service that read; any other action changes something. */
export const READ_ACTIONS = new Set(['findOne', 'findFirst', 'findMany', 'count']);

export const PLATFORM_WRITE_REFUSED = "This content type is the platform's own record: a person's account does not change it.";
export const PLATFORM_READ_REFUSED = "This content type is the platform's own record: a person's account does not read it.";

/** The condition that narrows a read of the type to the rows of the workspace `key`, or null when no row of it is read from a person's session
 * (a type that is withheld or has no workspace, and a type with no answer at all). */
export function ownRows(uid: string, key: string): Record<string, string> | null {
  const t = PLATFORM_TYPES[uid];
  if (!t || t.withheld || t.workspace === 'none') return null;
  return { [t.workspace]: key };
}
