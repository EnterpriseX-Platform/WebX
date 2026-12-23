# Administrators: who may do what in a workspace

Status: built, with no switch. It applies to every workspace, and nothing is migrated.
Section 6 says what members and operators notice.

A workspace has people with different roles. Some actions are the workspace's administrators' alone, because they change what the
workspace pays for, how its assistant behaves, whether its people must use a second factor, or who else is in it. Everyone else keeps
their own work and sees the rest of the workspace read-only.

## 1. Who an administrator is

One rule, asked everywhere (`mayChangeSignOnRules` in `webx-studio/lib/cms/signOnRules.ts`; adding people, a custom role, billing,
the agent's settings, the second-factor requirement and whose jobs a person sees all ask it, and there is no second copy):

- **A workspace that signs in the way Studio does by itself**: a member who has **no custom role** and the engine's **Editor** role
  or above. An operator (the engine's Super Admin) counts in every workspace, on its roster or not, unless a custom role is assigned
  to them on a roster (then, as for anyone who holds one, they do not). A person made on the spot with the lowest role (an Author),
  or given a custom role, is not an administrator.
- **A workspace whose people webx-control keeps**: webx-control's own word on the signed-in session (its administrator without a
  custom role, or a super admin), both ways: its "no" stands whatever role the person's engine account has. Someone who got in with
  the engine's own password sign-in is not one there, whatever their role, an operator on its roster included, and is told to sign
  in with their organisation's account.
- **A background job** is never an administrator, whoever started it.

## 2. What is administrators' alone

| What | Where | A member who is not one gets |
|---|---|---|
| Add people, remove people, change a person's role, change the sign-in provider, change the sign-on rules, make, change or delete a custom role | `docs/sign-on-rules.md`, section 3 item 9 | 403 "Only a workspace administrator can add people." and so on |
| **Cancel or resume the subscription** | `POST /api/billing/cancel` | 403 "Only a workspace administrator can cancel or resume the subscription." |
| **Change the plan** (go to checkout) | `POST /api/billing/checkout` | 403 "... can change the plan." |
| **Change the payment method** | `POST /api/billing/payment-method`, `POST /api/billing/setup-intent` | 403 "... can change the payment method." |
| **See the invoices** (amounts and links) | `GET /api/billing/invoices` | 403 "... can see the invoices." |
| **Change the agent's settings** (autonomy level, background jobs, schedules, local model, model name) | `PUT /api/agent/policy` | 403 "... can change the agent's settings." |
| **Require a second factor of everyone**, or stop requiring it | `PUT /api/cms/security` | 403 "... can change whether the workspace requires a second factor." |
| **Change field policies** (which fields of a content type are hidden or locked for a role: the workspace's own rows) | the Field access screen: `POST`, `PUT` and `DELETE` on `/api/cms/entries/api::field-policy.field-policy` | 403 "... can change field access policy." (a row that names no workspace holds every workspace, and is an operator's alone) |
| **See and control every person's jobs and schedules** in the workspace | the agent's job and schedule routes (section 3) | their own only; someone else's is "Unknown job" / "Unknown schedule" (404) |

What stays open to every member of the workspace: the plan's name and what is used of it, the subscription's renewal and
cancellation date (`GET /api/billing/subscription`), and the agent's settings as they are (`GET /api/agent/policy`,
`GET /api/agent/status`), because the assistant's panel, the Jobs tab and its indicator go by them; and where the second-factor
requirement stands (`GET /api/cms/security`), though the screens draw it only for those who may change it; and the field policies that
hold them (`GET` on the same type: the editor shows what is locked). A person's own second factor (setting one up, switching it off) is
theirs, whatever their role. Only the actions named here are limited; other settings follow their own rules.

When billing is not set up (no Stripe key, or plan limits off) every route answers the same whoever asks: the check comes after
that switch, so a workspace that does not use billing sees no difference.

## 3. Jobs and schedules

| | Own jobs and schedules | Other people's, in the same workspace |
|---|---|---|
| **A member who is not an administrator** | list, open, follow, start, pause, resume, cancel, answer a question; turn off, change, delete and run their own schedules | not listed, not counted by the indicator, not reachable by their id |
| **An administrator or an operator** | the same | list, open, follow, pause, resume, cancel, answer a question of any job; turn off and delete any schedule |

Another workspace's jobs and schedules are nobody's here, an administrator's included. Changing or running a schedule is still its
owner's alone (the run is made as that person, and keeps their rights), so an administrator is told so rather than shown a 404.

One thing is not narrowed: the activity log (Audit) is read by every member of the workspace, and it still records that a job or a
schedule was started, paused, cancelled or deleted, by whom and when (its id and its owner's e-mail address, never its title, its
steps or its result), as it records what people did to the workspace's content. That is the one way left for a member to learn that
someone else has one. Leaving those rows out for members who are not administrators needs the log's filter to exclude two kinds of
row at once, and the engine's filter takes one condition per field.

## 4. What the screens show

A person who may not do a thing is not offered it: the control is left out, not greyed.

- **Billing**: no Upgrade, Contact sales, Cancel, Resume, payment-method panel or invoices panel; a line says that the workspace's
  administrators manage them (or, where webx-control keeps the people and the person came in with the engine's password, to sign in
  with the organisation's account). The renewal date stays.
- **The agent's settings**: the form is read-only and has no Save, with the same kind of line. The tab stays, so people can see how
  the assistant is set. The assistant's "Settings" and "View plans" buttons, which open what they cannot change, are left out.
- **Security**: the card that requires a second factor of everyone, with its switch, is drawn only for those who may change it;
  `GET /api/cms/security` says so with `isAdmin`, by the checks a save makes. A person's own second factor is on the page for everyone.
- **Jobs and schedules**: the lists hold their own.
- **Field access**: the boxes are locked and there is no Save, with the same kind of line. The screen asks the answer the Users screen
  asks (`GET /api/cms/auth/access`, `people`), which is the check a save makes.

The screens are told by the server, with the checks the actions run: `GET /api/billing/subscription` and `GET /api/agent/policy` carry
`mayChange` (true or false) and, where the way they signed in is what stands in the way, `"why": "sign-in"`; `GET /api/agent/status`
carries `admin`. When the server cannot give the answer (webx-control cannot be asked how the workspace signs in), `mayChange` is left
out, the screen offers the action, and the server decides at the click: a change of the plan or of the agent's settings
answers 503 "The sign-in service cannot be reached." until webx-control answers. `admin` and the lists of jobs go the stricter way
meanwhile (no one is taken for an administrator: the assistant's Settings and View plans buttons are left out, and a person sees their
own jobs and schedules). Every line has its English and its Thai.

## 5. What an administrator can do

All of section 2, with one exception (section 6). A workspace's administrator reaches only their own workspace's subscription,
customer and jobs (the routes take no workspace from the caller), and an operator on no roster is let past the administrators' check
to what the routes give them: checkout says there is no workspace to bill.

## 6. What members and operators notice

- A member who is not an administrator (an Author, or anyone with a custom role) cannot change the plan, cancel, change the
  payment method, read the invoices, change the agent's settings or switch the second-factor requirement on or off, and sees only
  their own jobs and schedules. Their jobs and schedules stay theirs, and the administrators see them. The audit log shows each
  change of the requirement, as `security_mfa_require_enable` and `security_mfa_require_disable`.
- An administrator or an operator does all of it, but for an operator who is also on the roster of a workspace whose people
  webx-control keeps: with the engine's own password they are, there, no more an administrator than anyone else (as for adding
  people), and see their own jobs and schedules only. They sign in through webx-control to do what an administrator does there.
- A member who is not an administrator cannot change the workspace's field policies, or an Author could delete the row that locks
  their own role's fields. They read the policies that hold them. A row that names no workspace holds every workspace and is an
  operator's alone.
- When the operator hands those rows to the workspaces (`webx-control/tools/assign-field-policies.mjs --apply`), the copies are the
  workspace's own rows, so any of its administrators can change or delete them, a lock the operator set included. An administrator here
  is an Editor or above with no custom role, the same definition as for adding people. `--keep-platform` leaves the rows where they are:
  they stay an operator's alone and go on holding every workspace.
- A workspace with no administrator (everyone an Author) needs an operator to do these, or to make one.
- Where webx-control keeps the people, its word is final in both directions; a control session without the right to manage the
  workspace does not count as an administrator because the engine account behind the e-mail address is an Editor.
- The engine's own panel gives a person no way to these rows by hand. Strapi's Editor and Author roles hold no content-manager action
  on the platform's record types (the workspaces' records, field policies, custom roles, the audit log, page templates and versions,
  the search index, the agent's threads, jobs and schedules, second-factor enrolments, single sign-on credentials, the payment
  provider's ledger and the A/B counters), and the engine takes those actions off the two roles at every start, so a grant made by
  hand does not stay. Studio's server keeps the rows, on its shared account. The engine also holds a person's own panel session to the
  same rule whatever its role says: it changes none of those rows, and reads only its own workspace's rows of the types that hold
  no secret (field policies, custom roles, the audit log, page templates and versions, the search index). A role an operator made keeps
  what it was given. One that holds a read on a type the engine withholds (the workspaces' records, the agent's three, second-factor
  enrolments, single sign-on credentials, the ledger, the counters) is refused it, and the panel's homepage list of recently updated
  entries answers 403 for that role while it does: take the action off the role.

## 7. Where it is enforced, and the tests

| What | Where |
|---|---|
| The one definition | `webx-studio/lib/cms/signOnRules.ts` (`mayChangeSignOnRules`, `offerOf`) |
| The check, the offers, the billing and agent-settings routes' answers | `webx-studio/lib/cms/governance.ts` (`assertWorkspaceAdministrator`, `assertBillingAdministrator`, `billingAccess`, `saveAgentPolicy`, `getAgentPolicy`, `resolveAgentStatus`, `isWorkspaceAdmin`, `saveMfaRequirement`, `getSecuritySettings`) |
| The billing routes, the second-factor requirement's | `webx-studio/app/api/billing/{cancel,checkout,payment-method,setup-intent,invoices,subscription}/route.ts`, `app/api/cms/security/route.ts` |
| Field policies | `webx-studio/lib/cms/governance.ts` (`assertBookkeepingWriteAllowed`, which calls `assertWorkspaceAdministrator`); `docs/TECHNICAL.md` and `DEPLOY.md` say how they are kept |
| The screens | `webx-studio/components/Billing.tsx`, `components/agent/AgentSettings.tsx`, `AgentWorkspace.tsx`, `AgentPanel.tsx`, `components/MfaRequirement.tsx` (and the Enterprise edition's Security page), `components/FieldAccess.tsx` |
| The platform's own record types, held apart from a person's panel session | `strapi-cms/src/utils/platform-types.ts` (the table: whose rows, withheld or not), `src/index.ts` (`holdPlatformType`), `src/setup.ts` (`removePlatformTypeAccessFromPersonRoles`); `tests/platform-type-answers.test.ts`, `tests/platform-types.test.ts`, `tests/platform-type-roles.test.ts` |
| The tests, on the real route handlers | `webx-studio/tests/admin-only-actions.test.ts`; with webx-control's own binary, `tests/identity-people.test.ts`; the definition, `tests/sign-on-rules.test.ts`; field policies, `tests/field-policy-scope.test.ts` |
