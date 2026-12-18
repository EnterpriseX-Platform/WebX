# Sign-on rules: "Require single sign-on" and "Create accounts at first sign-in"

Status: built, and off. Both switches start off, and nothing is switched on for any workspace by building them. A workspace
that never touches them signs people in exactly as it did. One thing is not a switch and does change for every workspace: who may
add people, remove people, change the provider and change a custom role (section 3, item 9; section 7 says what that means for a
workspace that exists).

Two settings a workspace's administrator can choose, beside the workspace's single sign-on provider:

| Switch | On | Off |
|---|---|---|
| **Require single sign-on** (`requireSso`) | The workspace's people cannot sign in with a password; single sign-on keeps working. | Passwords work, as they always did. This is the default. |
| **Create accounts at first sign-in** (`autoCreate`) | Someone the provider vouches for and the workspace does not know yet is made a member, with the lowest role (Strapi's Author). | That person is turned away. |

They apply to a workspace on the Strapi engine that signs in through Studio's own single sign-on. A workspace that signs in
through webx-control keeps these settings there (section 8).

## 1. Where the settings are kept, and why there

In the workspace's record, in the `sso` field next to the provider's settings: `sso.requireSso` and `sso.autoCreate`, each an
optional true or false. One place for how a workspace signs in, and no second source that could disagree with it:

- `sso` is already a field the generic content routes cannot write (`TENANT_GOVERNED_FIELDS` in `lib/cms/governance.ts`), so the
  only way to change the two settings is the rules API of section 6, which checks who is asking.
- `sso` is a JSON field: the two switches need no schema change, no migration of live data and no new secret store. (The one
  thing the rules add to the engine's content model is the proof that the provider works, kept per person: section 3, item 1.)
- Absent means "nothing chosen", which behaves as before (section 4): a workspace whose record has never been written to is
  unchanged.

The rules themselves (what each setting means, who may change it, what a sign-in does) are in `lib/cms/signOnRules.ts`. It reads
no database and calls no engine, so the code that enforces them and the tests ask the same functions.

## 2. Require single sign-on: what happens when it is on

The rule holds only while the workspace's single sign-on is on, complete (a provider, a client and its secret on file) and able to
run (the secret on file can be read: it is stored encrypted, and a lost or changed encryption key would leave a provider that is
complete on paper and signs nobody in). With the provider off, unfinished or unable to run, nobody could sign in at all, so the rule
does not apply then (way out 1, section 5).

- **A password sign-in is refused** with HTTP 403 and `reason: "sso_required"`, before the password is tried, so a right and a
  wrong password get the same answer and the engine is never asked. The sign-in page says: "This workspace requires single sign-on.
  Sign in with your organisation's account." (`app/api/auth/login/route.ts`).
- **The second step of a password sign-in** (the code from an authenticator app) is refused the same way, and the half-made sign-in
  is dropped (`app/api/auth/mfa/verify-login/route.ts`). A sign-in begun before the requirement was turned on does not finish.
- **A session a password opened is not renewed** (`app/api/auth/refresh/route.ts`): it ends with the access token it has, within
  about half an hour of the requirement being turned on. A session single sign-on opened is renewed as before. The two are told apart
  by the account: single sign-on's accounts have a password nobody knows (the machine's), so an account with a single sign-on
  credential row that names it can only have been opened by the provider. (A row left from an account that was deleted in the
  engine's own admin and made again with a password names another account, and does not count.) When that cannot be decided the session is renewed as before: the
  engine does not say who the session is, the records of single sign-on cannot be read, or the whole question takes more than four
  seconds. The question is asked only where some workspace requires single sign-on: on an install where none does, a renewal is
  what it was, with no extra question to the engine about the session (the workspace list it looks at is the one every request
  already reads, kept for thirty seconds). Where one does, each renewal costs a question about the session and one about its
  account, within those four seconds.
- **It applies to people on the workspace's list of people** (the roster, `adminEmails`). Someone on no workspace's roster, such as
  the engine's own Super Admin that an operator signs in as, is never refused (way out 2).
- **It does not apply** to a workspace whose engine is not Strapi (single sign-on does not exist there, so the requirement cannot
  be turned on, and a stored value is ignored), nor to a workspace that signs in through webx-control (that has its own mode).
- If the workspace list cannot be read by a process that has never read it, nobody is let in by password (HTTP 503); a later failed
  read keeps the answer of the last good one. An install with no workspace at all is not "cannot be read": passwords work there.

## 3. How nobody is locked out

1. **Turning it on needs someone who got in through single sign-on, lately, with the provider as it is now.** Only an
   administrator (a member with no custom role and Strapi's Editor role) who is on the roster, and whose engine account has a
   single sign-on record (a record that names the account they have now), can turn it on, and only while the provider is on and
   complete. So the person turning it on can still sign in afterwards, and the workspace has at least one administrator who can.
   An operator can turn it off but not on.
   The provider also has to have been seen to work for that person, and lately. Every completed sign-in through a workspace's
   single sign-on writes, on the person's own single sign-on record (`provedWith`), under that workspace's key, a fingerprint of the
   provider's settings it completed with (the issuer, client, realm and the secret as stored, so it holds no secret) and the time.
   The requirement can be turned on only by someone whose record names, for this workspace, the settings the provider has now,
   within the last 24 hours (HTTP 409, "You have not signed in through single sign-on in the last 24 hours with the provider's
   current settings. Sign out and sign in again with your organisation's account, then turn this on: that way it cannot lock you
   out."). Changing any of the settings, or the secret, takes everybody's proof back until they sign in again, and the 24 hours
   cover a provider that stopped working at its end with nothing changed here (a secret that ran out, a client that was
   switched off). Without this a typo saved while nothing was required would pass every other check and lock everyone out the
   moment the requirement was turned on.
   It is the person's own proof, so one administrator's sign-in does not vouch for another who may not be in the provider's directory
   (a workspace that moved to another provider), and a person in two workspaces has a proof for each: one is made by signing in
   through that workspace's provider and says nothing about another's. A sign-in that began before the provider was changed
   records the settings it used, not the new ones. The time is written again at most once an hour (a sign-in within the hour of
   one that said the same writes nothing). For a workspace whose people use single sign-on today the proof is written by their first
   sign-in after this ships; nothing is written before then, nothing is migrated, and the workspace's own record is not written
   to at sign-in.
   The one new field (`provedWith`, optional, private, JSON) is on the record the engine keeps per person. **Deploy the engine's
   content model before Studio**: an engine without the field may refuse or ignore the write (Studio swallows that, so nobody is
   refused a sign-in for it), and until it has the field nobody can turn the requirement on. A record that names another engine
   account than the person's own (theirs was deleted in the engine's own admin and made again) is not theirs: it proves nothing,
   and a password session on that account is not renewed on its strength.
2. **Turning it off is always allowed** to any administrator and to an operator, whatever state the provider is in.
3. **The provider is held still while it is required.** The single sign-on screen refuses to switch the provider off or change its
   issuer, client, realm or secret (HTTP 409, "Turn that off before you change or switch off the provider"). Saving the same
   values again is allowed. A typo there would lock everyone out, and the person who made it would see it only when their own
   session ended.
4. **The last administrator who can sign in with single sign-on cannot be removed** from the workspace while it is required
   (HTTP 409). Another administrator has to sign in with it first, or the requirement has to be turned off. Only administrators
   count: someone the provider made with the lowest role can sign in and can change nothing, so they would leave nobody able to
   turn the requirement off or put the provider right. Whoever counts has a single sign-on record for the engine account they
   have now, which says (as in item 1, but with no time limit: nobody stops counting because a day went by) that they signed in
   through this workspace's provider as it is now, an engine account that is switched on (an account the deprovisioning job
   switched off, because the provider no longer lists the person, does not), and may change the rules. The person who is
   leaving is asked about first: taking off somebody who does not count is never refused for being the last. The others are asked
   eight at a time, and the asking stops at the first group that has someone who counts. When the records cannot be read (the
   engine's lists of records or of accounts, or the scheduler's credential it reads them with, fail) the answer is HTTP 503, "The
   single sign-on records cannot be read just now, so this cannot be checked. Try again in a moment; if it keeps happening, tell
   whoever runs this installation.", and not "this is the last person": that goes for the person who is leaving, and for the
   others when nobody who could be asked counts (somebody who counts settles it, whoever else could not be asked).
5. **A requirement saved while the provider was off or unfinished is dropped** the next time the provider is saved, with an audit
   row, so it cannot come back by itself with nobody there who has signed in through it.
6. The screen asks once more before turning it on, and says how many people have a password only (section 7; for a roster of up
   to 300 people, see the limit there).
7. **People are not added with a password while it is required** (HTTP 409 from the Users screen's Add): an account made with a
   password could not sign in, because the password is refused and the provider's sign-in cannot take over an account that
   exists (section 7). People join by signing in with the provider, while "Create accounts at first sign-in" is on or was never
   chosen. With it chosen off as well, nobody new can join until one of the two is changed.
8. **The requirement sleeps where single sign-on cannot run, everywhere.** If the provider's secret no longer decrypts (the
   encryption key was lost or changed), passwords work again until it is saved afresh: refusing them as well would lock everyone
   out. The screen shows the switch as saved and not in force, people can be added with a password and removed, and the provider
   can be put right. Saving it afresh drops the saved requirement, with an audit row (item 5), so it does not come back by itself.
9. **Adding and removing people, changing the provider and changing a custom role are for a workspace's administrators, in every
   workspace**, whether or not it chose either switch (403 otherwise: "Only a workspace administrator can add people.", "...
   remove people.", "... change the provider.", "... change roles."). An administrator is who may change the rules (section 6): a member with Strapi's Editor role or above
   and no custom role, or an operator (the engine's Super Admin). A person made on the spot with the lowest role (an Author), or
   given a custom role, is not one. Without this the lowest role would be only a name: Studio used to leave these to any
   member of a workspace that had chosen neither switch (section 7 says what the change means for a workspace that exists). A
   custom role is for them too because it is what says who counts as an administrator (a member who holds one is not): reading the
   roles stays for every member.
   Where webx-control keeps a workspace's people, the same is asked of the signed-in session there as before (an administrator
   without a custom role, or a super admin), and the provider is an operator's. The Users screen shows Add and Remove (and a
   person's role, where webx-control keeps them), the Roles screen its New, Edit and Delete buttons (a role can still be opened to
   read it), and the single sign-on screen its Save button, only to those who may use them:
   the server tells each screen by running the checks the actions run (`GET /api/cms/auth/access?tenant=<key>` answers
   `{ "people": true, "roles": true }`, each `true` or `false`, and `GET /api/cms/sso` carries `mayChange`), so nobody is offered a button that could only
   answer 403. A member who may not sees the list and the settings read-only, with a line that says why. Where webx-control keeps
   a workspace's people, a person who signed in with the engine's own password is refused whatever their role (the actions need a
   session webx-control made), so their line tells them to sign in with the organisation's account, and the answer says
   `"why": "sign-in"`. The same person is an administrator for the plan, the agent's settings and other people's jobs and
   schedules too: `administrators.md` has the one definition and the list.
10. **The records the rules go by are kept out of reach.** The record that says a person has a single sign-on account
    (`sso-credential`) and the multi-factor enrolments are not readable, writable, published or unpublished through the generic
    content routes, by anyone, and a scheduled release that names one fails with the same message instead of publishing it. A
    person's single sign-on record is deleted with their engine account. A record written or left behind would say an account
    exists for someone who has none, or that a provider was seen to work when it was not, which is what "who can sign in" and
    "who may turn the requirement on" go by.

## 4. Create accounts at first sign-in: what happens

Single sign-on has always made an account for anyone the provider vouched for, as an Editor, and put them on the workspace's
roster. A workspace that never chose keeps exactly that, so the switch has three states:

| State | Someone the provider vouches for, new to the workspace |
|---|---|
| Never chosen (the screen shows it as on, and says it is the old way) | Made an **Editor**, put on the roster. As it always was. |
| On | Made with the **lowest role, Strapi's Author**, put on the roster. |
| Off | **Turned away** ("There is no account for you in this workspace. Ask one of its administrators to add you."). No account, no credential row and no roster entry is made. Someone another workspace's sign-in made is not this workspace's member either. |

A member already on the roster signs in whatever the choice. The screen shows the never-chosen state as on: pressing the switch
there chooses off, and pressing it again chooses on (the lowest role). The API takes `autoCreate: true` straight away, so the
first value written is a choice even when it equals what the screen showed.

The lowest role is never a fall-back to something higher: if the engine has no Author role, no account is made and the sign-in
fails. This is decided in `ssoLogin` (`lib/cms/governance.ts`) by `planSsoSignIn`.

The old behaviour is kept for a workspace that never chose because "off means turned away, as today" is true only for a
workspace that signs in through webx-control (its `allow_jit` is off by default); the Studio's own single sign-on has always
made accounts. Making the default "off" for workspaces that never chose would be a change of behaviour for every workspace with
single sign-on, and is left for a decision.

## 5. Ways out

If single sign-on stops working while it is required (the provider is down, was misconfigured at its end, or an administrator
left):

1. **Switch the provider off by hand.** The requirement holds only while single sign-on is on, complete and able to run, so
   setting `"enabled": false` in the workspace's `sso` ends it at once, and passwords work again.
2. **An operator turns it off.** Someone on no workspace's roster, with the engine's Super Admin role, is never refused a password
   and may turn the requirement off for any workspace: on the single sign-on screen, or
   `PUT /api/cms/sso/rules?tenant=<key>` with `{"requireSso": false}`. This needs no new secret: the operator's own password.
3. **Edit the record in the engine.** In Strapi's own admin (Content Manager, Tenant, the workspace, its `sso` field) set
   `"requireSso": false`. It takes effect within thirty seconds, the age a workspace record may reach before it is read again,
   and at once after Studio restarts.
4. The engine's own admin sign-in is outside Studio and not touched by these rules.

An administrator who is locked out by the provider's own fault can do none of the first three: that is what the operator is for.
Keep at least one operator account (the engine's Super Admin on no roster) with a password you can reach.

## 6. The rules API

`GET /api/cms/sso/rules?tenant=<key>` returns what is set, whether it is in force, and what the caller may do:

```json
{ "requireSso": false, "requireSsoInForce": false, "autoCreate": true, "autoCreateAsBefore": true, "ssoEnabled": true,
  "mayChange": true, "mayRequire": { "ok": true }, "peopleWithoutSso": 3 }
```

`PUT /api/cms/sso/rules?tenant=<key>` with `{ "requireSso": true }`, `{ "autoCreate": false }` or both. What is left out stays as
it was. It answers with the same view. Refusals are plain: 400 for something that is not a true or false, or nothing to change;
401 not signed in; 403 not an administrator, or turning the requirement on without having signed in through single sign-on;
404 no such workspace; 409 the provider is not on yet, the person asking has not signed in through the provider in the last 24
hours with its current settings, the workspace signs in through webx-control, the provider is held by the requirement, or the last
administrator who can sign in; 503 the single sign-on records cannot be read just now, so what the answer goes by cannot be
checked (turning the requirement on, removing a person).
`mayRequire` says which of these stops the switch: `engine`, `sso_off`, `not_via_sso`, `provider_untested`, `not_admin`, `control`.

The API is the same in every edition. The switches are drawn on the single sign-on screen only where the edition has them; the
single sign-on screen of the other editions has no switches, and the enforcement above is the same everywhere.

Every change writes one row to the Audit log: `sso_require_enable`, `sso_require_disable`, `sso_autocreate_enable`,
`sso_autocreate_disable` (words in English and Thai in `lib/i18n.ts`, and in the log's filter).

## 7. Known limits

- **People with a password only cannot move to single sign-on.** An account made with a password (from before single sign-on, or
  added before the requirement was turned on) cannot be taken over by the provider's sign-in: it would make a second engine
  account for the same e-mail address, and the engine refuses it. This is how single sign-on has always been, and it is not
  changed here. With the requirement on those people are refused at the password and cannot get in through the provider either,
  until it is turned off or their old account is replaced. The screen counts them (`peopleWithoutSso`) and says so before the requirement is turned on. The person who
  turns it on is never one of them. Letting the provider take over an existing account is a separate decision.
- **The count of people with a password only** (`peopleWithoutSso`) asks the engine about each person on the roster, eight at a
  time, every time an administrator opens the card while the requirement is off (the engine's filter has no "any of"). It is made
  for a roster of up to 300 people; a bigger roster gets the question before turning the requirement on without the number, and
  the question still says that passwords stop working for everyone.
- **A person who already has a single sign-on account keeps its role.** The account belongs to the engine and is shared by every
  workspace the person signs in to (one account per e-mail address), so "the lowest role" is the role of an account made now.
  Someone whose account another workspace's sign-in made keeps the role it has, whatever this workspace chose.
- **Sessions already open** are not ended at the moment the requirement is turned on; they are not renewed, so they end with their
  access token (section 2). The engine's own admin sign-in is a different door.
- **A person on a roster who is also an operator** is treated as a member and refused a password. Operators should be on no roster.
- **An administrator in two workspaces** is proven for each by signing in through that workspace's provider: a record another
  workspace's sign-in made says where it was made, not whose it is, and it counts for this workspace (for turning the requirement
  on, and as someone who can still sign in) once they have signed in through this workspace's provider, and not before.
- **A proof can go stale at the provider's end**, with nothing changed here (a secret that ran out, a client that was switched
  off). Turning the requirement on asks for a sign-in within the last 24 hours for that reason; one that fails after it is on is
  what the ways out (section 5) are for. The last-administrator check does not forget someone because a day went by. A proof
  that two sign-ins through two workspaces at the same instant overwrite each other is written again by the person's next one.
- **The last-administrator check is slow when nobody counts**: it asks about the roster eight people at a time and stops at the
  first group with someone who counts, which is quick while somebody does, and goes through everybody on the roster when nobody
  does (the case it exists for, and the one where a removal is refused). A roster of thousands would make that refusal take a
  while.
- **Another instance with another encryption key** sees the requirement asleep (it cannot read the provider's secret, item 8):
  passwords work there, and a provider saved there saves the requirement off. Instances of one install share the key.
- **A `requireSso` written by hand into a WordPress workspace's record** is ignored by the password check (section 2), but the
  check on changing the provider (section 3, item 3) goes by the record alone and would hold that workspace to it. The check on
  removing people (item 4) holds nothing there: nobody signs in through single sign-on on that engine, so nobody counts. The rules
  API cannot write it there.
- **The last-administrator check is about removals.** Changing a person's role (to a custom role, or in the engine's own admin)
  can take the last administrator out of those who count, and two removals in the same instant each see the other person still
  there. Either leaves the operator's way out (section 5) as the way back.
- **A person on the rosters of two workspaces with different providers** has one engine account, which the deprovisioning job
  switches on or off by each workspace's provider in turn, as it always did. The last-administrator check goes by the account as it
  is when it asks.
- **When the records cannot be read the card may say "sign in first"**, because it asks without raising an error (it is a view);
  turning the requirement on in the same state says that the records cannot be read just now.
- **Two administrators saving in the same instant**: each save re-reads the record right before it writes it, after the slow
  checks, so what another save did a moment ago is kept. What is left is one round trip to the engine, in which a record changed by
  someone else can still be overwritten. A reload shows what the record holds.
- **A copy up to thirty seconds old, on another instance**: the checks for adding and removing people and for the last
  administrator go by the workspace record this process last read, which can be thirty seconds behind a change made on another
  instance. The provider's own save re-reads the record, as above.
- **The last-administrator count follows the engine's accounts as they are**: an account the deprovisioning job has not yet
  switched off, though the provider no longer lists the person, still counts until the job runs.
- **A lookup of an account by address** reads the engine's first twenty matches for the address, as it always did; an address
  that is part of twenty or more others would not be found.
- **Records left behind**: a single sign-on record whose account was deleted in the engine's own admin counts for nothing (the
  account has to exist, and the record has to name it), but stays until someone removes it; the multi-factor enrolment of a
  deleted account stays too. The re-making of a machine password goes by the account number the record names, without asking the
  engine whose that account is.
- **Who may add and remove people, change the provider and change a custom role changed for every workspace** (section 3, item 9). A workspace that
  had chosen neither switch used to leave these to any member, an Author included. Now only its administrators and an
  operator can, from the first request after Studio is updated: nothing is migrated and there is no setting to turn on. What an
  existing workspace notices: a member who is not an administrator (an Author, or anyone with a custom role) and who added or
  removed people, set the provider or changed a role for the others is told "Only a workspace administrator can ...", and the
  screens no longer offer them the buttons; an administrator or an operator does it instead. A workspace with no administrator at all (everyone an
  Author) needs an operator to add one. What is already in place does not change: the people, the provider and the roles stay as
  they were.
- **The rules' audit rows are best effort**, like every audit row in Studio: a failure to write one is swallowed, so a change can
  stand without its row if the engine fails at that moment.
- **The provider's e-mail address is taken as it comes.** Studio's own single sign-on does not check that the provider marks the
  address verified (the webx-control sign-in does); a provider that lets people claim an address would let them sign in as
  whoever has it on the roster. As before; adding the check is a change of behaviour for every workspace.
- **People single sign-on makes are not counted against the plan's seats**, as before.
- **The refusal of a password names the workspace** (`tenant` in the answer, so the sign-in page can offer that workspace's single
  sign-on), to anyone who asks with an address that is on its roster, whatever they type as the password. It shows that the address
  is a member of that workspace, as the refusal for a workspace that signs in through webx-control already does.
- **Single sign-on is for the Strapi engine only**, as before.
- **The rules API is not gated by plan.** The screen offers the switches where its edition has them; who may use them by plan is
  a separate decision.
- **The sign-in page's Thai** is where that page is translated; Studio's own page shows the English message as it shows all its
  messages.
- **webx-control has no "require single sign-on" setting.** A workspace in its `both` mode keeps passwords and the provider
  together; `control` mode refuses passwords altogether. Adding the same setting there is a change to webx-control and its tests.

## 8. Workspaces that sign in through webx-control

Such a workspace (mode `both` or `control`) keeps how it signs in in webx-control: its provider, whether people are made on the
spot (`allow_jit`) and with which role (`jit_role`), set by an operator. The screen shows what webx-control says, read-only, and
`PUT /api/cms/sso/rules` answers 409. Studio's own settings, kept in the workspace's `sso`, are not read for it: so there is one
source for each workspace, the one that signs its people in.

## 9. Where it is enforced, and the tests

| What | Where |
|---|---|
| The rules: defaults, who may change them, what a sign-in does | `webx-studio/lib/cms/signOnRules.ts` |
| Reading and writing the switches; the password check; the sign-in plan; the provider held still and proven per person; the last administrator; who may add and remove people and change a custom role | `webx-studio/lib/cms/governance.ts` (`getSignOnRules`, `saveSignOnRules`, `passwordSignInRequiresSso`, `someWorkspaceRequiresSso`, `passwordSessionEnds`, `ssoLogin`, `providerFingerprint`, `rememberSignedIn`, `saveTenantSsoConfig`, `governed.auth.create`, `governed.auth.remove`, `saveCustomRole`, `deleteCustomRole`, `assignCustomRole`, `forgetSsoCredential`) |
| The one field the rules added to the engine's content model | `content-model/api/sso-credential/sso-credential/schema.json` (`provedWith`, JSON, private) |
| The password sign-in, its second step, the renewal | `webx-studio/app/api/auth/login/route.ts`, `app/api/auth/mfa/verify-login/route.ts`, `app/api/auth/refresh/route.ts` |
| The rules API | `webx-studio/app/api/cms/sso/rules/route.ts` |
| What the Users, Roles and single sign-on screens are told about who may use Add, Remove, the role buttons and Save | `webx-studio/app/api/cms/auth/access/route.ts`, `GET /api/cms/sso` (`mayChange`), `offerOf` in `lib/cms/signOnRules.ts` |
| What the sign-in page says | `webx-studio/components/login/messages.ts`, `useSignIn.ts` |
| Tests: off is unchanged; on is enforced; nobody is locked out; accounts made on and off; who may add, remove, change the provider and change a role | `webx-studio/tests/sign-on-rules.test.ts` |
