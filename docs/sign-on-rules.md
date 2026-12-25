# Sign-on rules: "Require single sign-on" and "Create accounts at first sign-in"

Status: built, and off. Both switches start off, and nothing is switched on for any workspace by building them. A workspace
that never touches them signs people in as it does without these rules. One thing is not a switch and does change for every workspace: who may
add people, remove people, change the provider and change a custom role (section 3, item 9; section 7 says what that means for a
workspace that exists).

Two settings a workspace's administrator can choose, beside the workspace's single sign-on provider:

| Switch | On | Off |
|---|---|---|
| **Require single sign-on** (`requireSso`) | The workspace's people cannot sign in with a password; single sign-on keeps working. | Passwords work. This is the default. |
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
- Absent means "nothing chosen" (section 4): a workspace whose record has never been written to signs people in as it does
  without these rules.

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
  about half an hour of the requirement being turned on. A session single sign-on opened is renewed. The two are told apart
  by the account: single sign-on's accounts have a password nobody knows (the machine's), so an account with a single sign-on
  credential row that names it can only have been opened by the provider. (A row left from an account that was deleted in the
  engine's own admin and made again with a password names another account, and does not count.) When that cannot be decided the session is renewed: the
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
   one that said the same writes nothing). The proof is written by the person's own sign-in; nothing is migrated, and the workspace's own record is not written
   to at sign-in.
   The field `provedWith` (optional, private, JSON) is on the record the engine keeps per person. **Deploy the engine's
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
   given a custom role, is not one. Without this the lowest role would be only a name (section 7 says what it means for a member
   who is not an administrator). A
   custom role is for them too because it is what says who counts as an administrator (a member who holds one is not): reading the
   roles stays for every member.
   Where webx-control keeps a workspace's people, the same is asked of the signed-in session there (an administrator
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

Single sign-on makes an account for anyone the provider vouches for, as an Editor, and puts them on the workspace's
roster. A workspace that never chose gets exactly that, so the switch has three states:

| State | Someone the provider vouches for, new to the workspace |
|---|---|
| Never chosen (the screen shows it as on, and says nothing has been chosen yet) | Made an **Editor**, put on the roster. |
| On | Made with the **lowest role, Strapi's Author**, put on the roster. |
| Off | **Turned away** ("There is no account for you in this workspace. Ask one of its administrators to add you."). No account, no credential row and no roster entry is made. Someone another workspace's sign-in made is not this workspace's member either. |

A member already on the roster signs in whatever the choice. The screen shows the never-chosen state as on: pressing the switch
there chooses off, and pressing it again chooses on (the lowest role). The API takes `autoCreate: true` straight away, so the
first value written is a choice even when it equals what the screen showed.

The lowest role is never a fall-back to something higher: if the engine has no Author role, no account is made and the sign-in
fails. This is decided in `ssoLogin` (`lib/cms/governance.ts`) by `planSsoSignIn`.

**Single sign-on makes people who are new, and does not take one who already exists**, whatever the choice. A workspace's
provider is whichever its administrators point it at, so what it says of an address says nothing about who holds the address. A
person is made an account, and put on the roster, only when no single sign-on account exists for their address and no other
workspace lists it. Someone who already has a single sign-on account (whichever workspace's sign-in made it, this one's included:
no account is anybody's by the name of the workspace that made it, because a name can be taken again), or whose address another
workspace lists, is refused by a workspace that does not list them (the refusal above: 403 `unknown_user`) until its roster does,
which an operator sees to; so is one whose first sign-in stopped before the roster was written. A person already on its roster
signs in as ever, whichever workspace made their account. A workspace that webx-control keeps asks the same: adding someone who has
an account that is not only the workspace's, or whom another workspace lists, is an operator's, because Strapi gives an address one
account and Studio one workspace. So is changing the role of someone webx-control made on the spot (at their first sign-in) whom the
workspace's Strapi roster does not list, when another workspace lists them: the change would list them here and make their account.
An address is the address without spaces around it and in lower case: Add makes the account and the roster entry that way, and a
roster entry with spaces around it is another address, which lets nobody in. (Asking who else lists an address reads past such
spaces, so a mistyped entry refuses more and never admits.)

A person two workspaces list lands in one of them whichever provider they sign in through: Studio resolves the person to the last
workspace that lists them, in the engine's own order of workspaces, oldest first (a password's session names no workspace). So a workspace's
provider signs in the people it would open that workspace for, and refuses a person who is on its roster and on another's when the
other is the one they land in (403 `other_workspace`: "Your address belongs to another workspace too, which a sign-in here would not
open. Sign in through that workspace's single sign-on, or with your password."), making no account and writing no roster. The words
name no workspace. Such a person signs in through the provider of the workspace they land in, or with their password. The
landing is looked up in the workspace list that every request reads, kept for thirty seconds, so a person an operator has just
listed on a second roster can still sign in through either provider until that copy is renewed.

**A session a provider opened is that workspace's.** The callback seals the engine's two tokens (`lib/providerSession.ts`, with the key
the second-factor step uses, made from `STRAPI_INTERNAL_SECRET`) together with the key of the workspace whose provider opened the
session, so the browser can neither read them nor take the workspace off. Where the person is placed in another workspace than that
one (the workspace they signed in through removed them while another keeps them, or a newer workspace listed them) every request of
the session is refused (401, "This sign-in was made for another workspace: sign in again."), its renewal ends it (401, reason
`workspace_changed`, the cookies taken off) and the page sends them to the sign-in, to sign in through the provider of the workspace
they are placed in. An operator is on no roster and is not ended; a person on no roster is refused as ever (403, "This account belongs
to no workspace."). A password's session names no workspace and is held to none; nor is a session a provider opened before sessions
were sealed, which runs out at its normal time. Changing `WEBX_SESSION_COOKIE` ends every session at once.

The same goes for the other two ways an account is made for an address, because an address a workspace lists is that workspace's
whether or not the engine has an account for it yet (a person whose people webx-control keeps may have none). Public sign-up
refuses such an address (409, "That e-mail address already belongs to a workspace."). So does Add, in a workspace on any engine
(the roster is Studio's whichever engine the workspace is on) and in one that webx-control keeps (409, "This person is already a
member of another workspace: an operator adds them."), unless the workspace lists the address already or, in a workspace that does
not sign in through webx-control, the person adding is an operator. All of them read the workspace list afresh when they ask who
lists an address, and wait (503) while it cannot be read, so that no account is made on a guess. The list is read a page at a time,
oldest first by the engine's own number (so that a record written between two pages cannot make one workspace be read twice and
another not at all), until the engine's own count of workspaces is reached; one that cannot be read to its end (a page fails, or the
pages do not add up to the count) is an unreadable list. Each of those questions answers from its own read of the list, never from a copy another
request holds, and is 503 when that read fails. The engine places a person by the same list, read to its end, and refuses on the
content it scopes by workspace an account that is not a Super Admin's and that no workspace lists (403, "This account belongs to no
workspace."): `strapi-cms/src/utils/tenants.ts`, `isUnplacedAdmin` in `strapi-cms/src/index.ts`. A Studio that runs against an engine
that has not been updated asks it where it places a person whose workspace stands past the first five hundred of the list (what such
an engine reads), and goes on only when it names the same workspace (`engineConfirmsPlacement`). Where webx-control keeps the
workspaces' records (`WEBX_CONTROL_HOLDS=tenant`) it asks about everyone, because the rosters it reads there are a copy of Strapi's,
which the engine places people by: a person the engine places elsewhere, or nowhere, is refused (403) until the two agree: the copy
is made after Strapi's change, the engine's own map of who belongs to whom is kept for up to thirty seconds (the process that writes a
workspace's record forgets it at once, another replica of the engine reads the change within the thirty), and an answer of the
engine's that disagrees with Studio's is not kept, so the next request asks again. The list is put in the engine's order of workspaces (its own number, oldest first) whichever of the two answered it. The engine's console API (the
screens' branding, users, export and context) and its dashboard (the counts and the monthly report) act for an account that is
not a Super Admin's in that same workspace, the newest roster that lists it, whatever workspace the request names, and whichever one
the engine would otherwise make of a request that names none (the one its Host belongs to, or the default workspace); an account no
roster lists has none and is refused, and counting every workspace together is a Super Admin's alone. A workspace's own service account
(`svc-<key>@…`), which no roster lists, has in both the workspace that webx-control's signed token names, when it is the account's
own, for the person and with the role the token names, and none without one. A shared service account (the scheduler's, or one
`WEBX_SERVICE_ACCOUNTS` names) is placed as any account is: where it is a Super Admin, as the scheduler is by its seed, it names the
workspace the request names (what Studio's count of a workspace's items asks as); where it is not, normally no roster lists it and it
is refused, with a token or without, and that count answers 0 as it does for any refusal (the scheduler is made a Super Admin when the
engine first creates it, and a restart does not change an existing account's role). Only a Super Admin or an Editor of the engine changes a
workspace's branding (`strapi-cms/src/utils/admin-scope.ts`). Its users route lists, for an account that is not a Super Admin's, the
people the workspace's roster lists and no other account of the engine, and writes the roster only for a Super Admin or an Editor who has no
custom role (for a person acting through a workspace's own service account, for the administrator webx-control's token names); apart from
a Super Admin, whoever writes it may not put on it, as Add may not, an
address another workspace lists, one the engine already has an account for, or a service account's (409, one answer whichever it
is; an operator adds such a person). Studio's engine proxy (`app/api/strapi`),
through which the screens reach those routes with the person's own token, asks first what every other route asks: who the person is
and where they are placed (a person no roster lists, or a session another workspace's provider opened, is refused there and nothing
is sent on), and for the routes that decide by a workspace it names the person's own, whatever `?tenant=` the request brings or
leaves out, unless they are an operator.

Those routes are under `/api/`, which the engine's second-factor gate (`MFA_ENABLED`, on by default) leaves open, and they ask the engine's
own `/admin/users/me` whose token the request carries, a call to a path the gate does guard. So with the gate on they ask the request for what
the gate asks of the admin panel: the internal secret (`STRAPI_INTERNAL_SECRET`), which only Studio's server sends, or the gate's cookie of a
person who has passed it. At the engine's own door, a request with a token alone, or with a cookie that is forged, foreign or has run out, or a
secret that is not the engine's, is refused (403) before the route reads anything, and the call to `/admin/users/me` carries exactly what the
request brought, the secret as it was sent or that one cookie and nothing else; the engine never puts the secret it holds into a call for a
request that did not bring it. The gate is as strong as the code it asks for (`MFA_SECRET`), which a deployment sets to a random key of its own of 32 base32
characters, made from 20 random bytes (the gate needs at least 128 bits, not counting zero bytes at the end): left empty, set to a shorter
key, to zero bytes only, or to a key anyone can write, one that holds the sample key that TOTP documentation publishes (`JBSWY3DPEHPK3PXP`,
in any spelling) or the key RFC 4226 and RFC 6238 test with (the digits `1234567890`), holds a part of itself twice, runs in the order of
the base32 alphabet or of a keyboard's rows, steps up or down in its bytes, or has fewer than eight different bytes, the gate has no key, takes no
code, and says so in the engine's log. No rule tells words from random characters, so the key is made with a generator and never typed. Zero bytes at the end of a key (`A`s, in base32) make the
same codes as the key without them, so they do not count towards its length, and the sample key with `A`s after it is still the sample key. Studio's
server sends the secret on the four routes its proxy passes on (`api/analytics/summary`, `api/analytics/report`, `api/console/context` and
`api/console/branding`), on the plan's count of a workspace's items and on the media library's calls, and on no other path of the proxy. With the
gate off they ask for the token alone.

A request names its workspace as one string: `?tenant=acme`, or the header `X-Tenant`. One that names it in any other form (a list, an
object) is for a workspace nobody has, the same as a key nobody has. A request Studio makes for a person signed in through webx-control,
with the acting headers, is for that person's workspace and no other: the engine holds it there whatever `?tenant=`, `X-Tenant` or the Host
say, refuses one that names another, and lists that workspace only (the dashboard's workspaces, the console's context and accounts). The
engine checks the token against the keys `webx-control` publishes (the two variables of `DEPLOY.md`, C4 step 8) and refuses a request whose
token it cannot check or does not accept. The query Studio's proxy passes on for the routes that are for a person's own workspace is built
from that workspace and the few parameters the route takes, and a request with more than 50 parameters is refused; the proxy has no route
for uploading, since a file goes up through the media library, which says whose it is: the engine places the file, as it makes it, in the
workspace of the person it is uploaded for, whom webx-control's signed token names, and refuses an upload that names a person on a token it
cannot check (nothing is made). The routes of Strapi's own media library (the upload plugin) that read, change or remove a file or a folder
that is already there are for Super Admins, and Studio does not use them. A file is
linked to an entry in the entry, never when it is uploaded (an upload that names an entry, with `ref`, `refId` or `field`, is refused), and
a media field of a write names the files the entry's workspace holds, or the ones the person writing uploaded themselves that no workspace
has claimed yet, or, for a visitor's form, the file that same request made: a write that names any other file is refused as a whole, with
the same answer for a file another workspace holds, one someone else uploaded and a number that is no file, and a Super Admin, or a
request made with a full-access API token, links what they choose. A link an entry has already stays as it is when the entry is saved
again. A relation is held the same way: a write links the entries its workspace holds and those of a type no workspace holds, and the
relation picker of Strapi's admin panel offers those and no others, a relation to a workspace offering its own (a Super Admin is offered,
and links, whatever they choose); the i18n plugin's two reads of an entry (the fields it has in common between its languages, and what a
fill from another language takes) find an entry of the person's own workspace only, as the picker does. A link is written as a number (or, for an entry, the number of its document), alone, in a list, in `set`
or in `connect`, with a position where the relation has one, and in no other form: a number written another way, a record keyed by
position, a component or a dynamic zone's item that does not say what it is, and any `__pivot` or `__type` are refused as a whole. One
write names at most a thousand files and a thousand entries. A write does not choose the number of the entry or the document it is made
on: the engine numbers a new entry and a clone, an update changes the entry it is addressed to, and an `id` or a `documentId` in the data
of the write is not used. A write does not name who made an entry either: the engine records that, and a key that is the name of the column
that holds it (`created_by_id`, `updated_by_id`) is refused.

Add asks its questions in one order whoever the address belongs to: who may add, the requirement, the seats, a password and the role
the request brings, and then the address, the roster question and the engine's accounts together, so that an address a roster lists
and an account no roster lists meet the same answer at every step. An address whose engine account is an operator's or the
scheduler's is refused by Add in a workspace on any engine (unless an operator adds them), as it is by Add and by a role change in
one webx-control keeps: listing it would narrow the account to that workspace.

An address that has an engine account which no roster lists is told in the same words as one a roster lists: public sign-up and Add
answer it with the same status and text as above, and the provider's sign-in with the same 403 `unknown_user`, so asking says
nothing of which it is. (For a person this workspace lists already, Add answers as the engine does.) What cannot be hidden is the
answer for an address nobody holds, which is made: a workspace, a person, an account. The provider's sign-in also counts the
sign-ins it refuses to each calling address, as many in as long as the password sign-in's attempts are counted (ten in ten minutes,
`WEBX_AUTH_RATE_MAX`; `lib/refusedSignIns.ts`), and answers "The sign-in service cannot be reached — please try again shortly."
(`sso_unavailable`) to an address that has reached that number: the middleware counts POSTs before a handler answers, and cannot
count what the callback, a GET, refuses. A callback takes its place in the count before it asks anything and gives it back unless it
is refused, so callbacks that arrive together are each held to the number; the count is of those under way as well as those refused.

What puts a person on a workspace's roster, or takes them off it, in a workspace on the Strapi engine (a first sign-in, Add, Remove)
takes turns per workspace: each writes the roster as it is then and reads it back, so people who sign in for the first time at the
same moment (an organisation's first morning with single sign-on), or an administrator adding or removing someone meanwhile, do
not drop one another.

A workspace that never chose gets the Editor rule because "off means turned away" is true only for a
workspace that signs in through webx-control (its `allow_jit` is off by default); the Studio's own single sign-on makes
accounts. Making the default "off" for workspaces that never chose would be a change of behaviour for every workspace with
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
  account for the same e-mail address, and the engine refuses it. With the requirement on those people are refused at the password and cannot get in through the provider either,
  until it is turned off or their old account is replaced. The screen counts them (`peopleWithoutSso`) and says so before the requirement is turned on. The person who
  turns it on is never one of them. Letting the provider take over an existing account is a separate decision.
- **The count of people with a password only** (`peopleWithoutSso`) asks the engine about each person on the roster, eight at a
  time, every time an administrator opens the card while the requirement is off (the engine's filter has no "any of"). It is made
  for a roster of up to 300 people; a bigger roster gets the question before turning the requirement on without the number, and
  the question still says that passwords stop working for everyone.
- **A person who already has a single sign-on account keeps its role.** The account belongs to the engine and is shared by every
  workspace that lists the person (one account per e-mail address), so "the lowest role" is the role of an account made now.
  Someone whose account another workspace's sign-in made keeps the role it has, whatever this workspace chose, and signs in to this
  workspace once it lists them (section 4).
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
  switches on or off by each workspace's provider in turn. The last-administrator check goes by the account as it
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
- **A lookup of an account by address** reads the engine's first twenty matches for the address; an address
  that is part of twenty or more others would not be found, and is then answered as the engine answers it (400), not as the
  sentences above.
- **Records left behind**: a single sign-on record whose account was deleted in the engine's own admin counts for nothing (the
  account has to exist, and the record has to name it), but stays until someone removes it; the multi-factor enrolment of a
  deleted account stays too. The re-making of a machine password goes by the account number the record names, without asking the
  engine whose that account is.
- **Who may add and remove people, change the provider and change a custom role is the same in every workspace** (section 3, item 9). Only a
  workspace's administrators and an operator can: there is no setting to turn on and nothing is migrated. A member who is not an
  administrator (an Author, or anyone with a custom role) who adds or removes people, sets the provider or changes a role for the
  others is told "Only a workspace administrator can ...", and the screens do not offer them the buttons; an administrator or an
  operator does it instead. A workspace with no administrator at all (everyone an Author) needs an operator to add one.
- **A provider makes people who are new, and does not join one who already exists** (section 4). A workspace with single sign-on
  refuses, until it lists them, a person who already has a single sign-on account or whose address another workspace lists,
  whatever it chose: there is no setting to turn on and nothing is migrated. A person who signs in to its provider for the first
  time and already has an account (made by another workspace's sign-in, or by an earlier sign-in of its own that stopped before
  the roster was written) is told "There is no account for you in this workspace", and an operator lists them there. Everyone on a
  roster signs in (a person two workspaces list, through the provider of the workspace they land in: section 4), and so does
  everyone who is new to the engine and to every roster. Public sign-up and Add refuse an address another workspace lists too: that
  person's account is made by the workspace that lists them. So does a role change in a workspace webx-control keeps, for a person
  webx-control made on the spot whom Strapi does not list.
- **What is not closed** by the questions above. None of it is a way to sign in as somebody else.
  - Each of them reads the workspace list afresh (public sign-up, the first sign-in of someone new, an Add of an address this
    workspace does not list). Public sign-up is limited to ten in ten minutes per address, and so are the sign-ins the provider's
    callback refuses; many addresses together can still cost the engine one read each. The count is per client address as
    `lib/clientAddress.ts` works it out, as the password sign-in's is: where no reverse proxy is trusted (`WEBX_TRUSTED_PROXIES`),
    callers share one count.
  - What lists a person on a roster, and what it asks first. Add (in a workspace on any engine, and in one webx-control keeps), a
    first sign-in of someone new and public sign-up make an account and list the address; a role change in a workspace webx-control
    keeps lists a member webx-control made on the spot. Each asks whether another workspace lists the address. Add and sign-up ask as
    well whether the engine has an account for it that no roster lists (an operator's, the scheduler's, or one another workspace's
    sign-in made); in a workspace webx-control keeps Add asks that for an operator included, since it lists an address that has an
    account, and asks about an operator's or the scheduler's account for a person webx-control has already as for a new one. A
    role change asks only about an operator's account (the Super Admin role), because the next try of a role change that stopped
    half way finds the account it made. Where a refusal above says an operator lists the person, the operator puts the address
    on the workspace's roster (the list of e-mail addresses in its record) directly: through the generic entries route for the record,
    signed in as an operator, or in the engine's own admin panel. A workspace whose people webx-control keeps needs the person to be a
    member there as well.
  - Add, Remove and a role change in a workspace webx-control keeps read the workspace's roster afresh before they write it, but
    do not take their turn on it or read it back, as the first sign-ins, Add and Remove of the other workspaces do: two of them at
    the very same instant can undo one another's change to the roster (an entry dropped, or one kept that was taken off).
    webx-control has the right people either way; doing the same change again brings Strapi in step. The read is their own: a roster
    that cannot be read is refused (503) and nothing is written from the copy this process holds, and an engine account that no
    roster lists any more is deleted only on such a read too (left where it cannot be had).
  - `webx-control/tools/users-map.mjs`, which maps accounts when a workspace's people move to webx-control, reads a roster entry
    with spaces around it as the person it lists, where Studio does not (the entry is another address and lets nobody in), so it
    can map a person whom Studio does not let in until the entry is corrected.
  - Taking turns on a workspace's roster holds the people behind one that waits: an engine that does not answer holds the first
    sign-ins, Adds and Removes of that workspace until it does. A roster written by another process at the very instant (a second
    instance, the engine's own admin) can still take one write: each write is read back and made again up to three times, and a
    person whose roster write fails (503) is left with an account and no roster entry, which an operator lists.
  - A role change in a workspace webx-control keeps asks who else lists the address and whether its engine account is an operator's,
    but not whether the engine has another account for it that no roster lists (Add asks both): a person webx-control made on the
    spot, whose address is such an account's (one that is not a Super Admin's and that no roster lists), could be listed on the
    workspace's roster by a role change, which takes the account to that workspace. It needs a workspace whose people webx-control
    makes on the spot (`allow_jit`), which an operator switches on.
  - The seat check of an Add and the last-administrator check of a Remove read the workspace's record as this process last read it (up
    to thirty seconds old), before the roster's turn: two Adds at the same instant can each find a seat free and exceed the plan's
    count by one, and two Removes each see the other person still there (the item above on removals says what that leaves). Neither
    reaches another workspace. Deciding inside the turn would hold the people behind a check that asks the engine eight people at a
    time.
  - A Studio that goes out before the engine is updated refuses, for a person whose workspace stands past the first five hundred, what
    it cannot confirm with the engine (403, or 503 when the engine cannot be asked); that is Studio's only. An engine that has not
    been updated reads five hundred workspaces for its own admin panel and its console API, so an account that is not a
    Super Admin's, whose workspace is past them, reads unscoped there until the engine is updated: update the engine first. Nor does
    such an engine apply to its console API and its dashboard what section 4 says of them (the workspace an account acts in, who
    changes the branding): Studio's engine proxy applies it to what goes through it, and the engine to what reaches it any other way,
    so both are needed, the engine first. A Studio that goes out first opens nothing that was shut.
  - **Deploy every engine replica first, then Studio.** While the two versions serve together (a rolling update, or more than one
    engine or Studio): an engine replica that has not been updated decides for what reaches it directly by the rules of its own version, so the narrowing
    of the dashboard and the console to the person's own workspace, and the rule on who changes the branding and the roster, hold on
    the updated replicas only; a Studio that has not been updated behaves by the rules of its own version, and what an updated engine decides for itself
    holds whichever Studio is in front of it; and where Studio asks the engine where it places a person (past the five hundredth
    workspace, or where webx-control keeps the workspaces' records), an updated and an old replica can answer differently, so some
    people are refused (403) now and then until the last replica is updated. A person is never let through on that: the refusal is
    what a difference between the two does.
  - **A Studio that goes out before its engine** (or an engine rolled back under an updated Studio) fails every upload made for a person
    signed in through webx-control: Studio claims the file straight after it is made, and an engine that is not updated refuses the claim.
    Update the engine first.
  - **The platform's own record types** (the workspaces' records, field policies, custom roles, the audit log, page templates and
    versions, the search index, the agent's threads, jobs and schedules, second-factor enrolments, single sign-on credentials, the
    payment provider's ledger and the A/B counters) are held apart from a person's own panel session by the engine
    (`strapi-cms/src/utils/platform-types.ts`), and Studio reads and writes the ones it keeps on its shared account. This is the opposite
    order to the two items above, so roll the engine and Studio out together: an engine updated in front of a Studio that is not
    answers 403 to the owner's read of a page's A/B counters, and the AI search index then writes and finds nothing, until Studio
    follows; a Studio updated in front of an engine that is not behaves as it did. The engine takes those types off Strapi's Editor
    and Author roles at every start, and **a role made by hand in the engine's panel keeps what it was given: take the platform's
    types off the roles you made**, or the panel's home-page list of recently updated entries answers 403 for a role that still holds a
    read on one the engine withholds.
  - The binding of a provider's session to its workspace is Studio's: the engine's own admin panel honours the engine's session as
    ever. A Studio with no `STRAPI_INTERNAL_SECRET` seals under a key its process made up, so a restart (or a second instance) ends
    the sessions it sealed; every install has the secret.
  - The engine's own admin panel can write any workspace's roster without these questions, and its console API's roster write asks
    two of them (that the caller is one of the workspace's administrators, and Add's refusals of an address another workspace
    lists, one the engine already has an account for and a service account's), not the seats, the requirement or the last administrator: an installation that
    reaches the engine from browsers has nothing of Studio's in front of that door. The engine is meant to be on a private network.
- **The engine's second-factor page counts tries by the client's address.** The page at `/api/mfa`, the gate of the engine's own admin
  panel, takes ten tries in ten minutes from one address, and nothing the request says about itself changes that count: not an
  e-mail it names, and not a service account's address. The address is the one the engine works out for the request, the same one the
  engine's own other per-address limits count (`middlewares/rate-limit.ts` and the public routes' own counts) and its traffic log
  records: the address the connection came from or, with `TRUST_PROXY` set (`.env.production.example`), the `X-Forwarded-For` entry
  your reverse proxy added. The limits count an IPv6 address by its /64, as Studio does, so moving about inside one /64 gives no
  fresh count; a caller given a larger block (a /56 or a /48, which providers and tunnel brokers give out) has a count for each /64 of
  it. So the page also counts the wrong codes of all clients together: past thirty in ten minutes it takes no code from anyone, right or
  wrong, and answers 429 with the time to come back, until the oldest of them is ten minutes old. The engine's log counts each wrong code,
  with the address it came from, and says when the page closes. Studio's server never uses the page (it brings the internal secret), so only browsers wait,
  and a browser that passed the gate before does not: at a right code the page gives it a pass for 90 days (the cookie `webx_mfa_pass`,
  sent only to the page), and with it the page takes its codes whatever others sent, five wrong ones in ten minutes for each pass, none
  of them counted toward the thirty or the address's ten tries; past five, that browser waits until the oldest is ten minutes old,
  even while the page takes others' codes. A code gives a new pass only to the first browser that enters it, and none if that browser
  brings a pass. A browser that brings its pass is given it again for 90 days at every right code. A browser with no pass is given
  none for a code another browser entered first: it passes the gate with no pass. A copy of a pass works as the pass does, and spends
  the same five, until it runs out. A caller that sends wrong codes on purpose can keep the engine's own panel closed to browsers that
  hold no pass, and guesses no faster than thirty codes in ten minutes, and five more for each pass it holds, one pass at most for each
  code it knew. Changing `MFA_SECRET` voids every pass; changing `MFA_COOKIE_SECRET` (or `ADMIN_JWT_SECRET`, while that is the one in
  use) voids every pass and every gate cookie. When someone who knew the key leaves, change both: a key change alone leaves the gate
  cookies already given to run out within their eight hours. After either change a browser gets a new pass at the next right code it
  is the first to enter, while the page is open. Each engine process keeps these counts for itself, and the codes that came in: behind
  several processes each has its own thirty, its own ten for an address and its own five for a pass, and a code can give a pass at
  each; a restart starts them afresh.
  **Without `TRUST_PROXY`, behind a reverse proxy every client has the proxy's address, and clients that share an address share one
  budget of ten tries in ten minutes, browsers with a pass apart.** A `TRUST_PROXY` above the number of proxies that add an entry lets a caller choose
  the address it is counted under. Strapi's own limiter of the panel's sign-in (`/admin/login`) counts by e-mail and the address the
  connection came from, whatever `TRUST_PROXY` says.
- **The gate's cookie is the browser's, not an account's.** A right code at `/api/mfa` lets that browser through the gate for eight
  hours, whoever then signs in to the panel. The code page comes before the panel's own sign-in, and the gate has one key for everyone
  who uses the engine's own panel, so tying the cookie to an account would keep out no one who knows a code; each person still signs
  in to the panel with their own password after it. Keys of their own for each person are a change of the gate.
- **The gate's cookie and its pass are not marked `Secure`.** The engine serves plain HTTP and, behind a reverse proxy that ends TLS,
  cannot tell that the browser came over HTTPS (it does not believe `X-Forwarded-Proto`). Have the proxy send plain HTTP on to HTTPS
  and send `Strict-Transport-Security`, so that a browser never sends either cookie over plain HTTP.
- **The rules' audit rows are best effort**, like every audit row in Studio: a failure to write one is swallowed, so a change can
  stand without its row if the engine fails at that moment.
- **The provider's e-mail address is taken as it comes.** Studio's own single sign-on does not check that the provider marks the
  address verified (the webx-control sign-in does); a provider that lets people claim an address would let them sign in as
  whoever has it on the roster. Adding the check is a change of behaviour for every workspace.
- **People single sign-on makes are not counted against the plan's seats.**
- **The refusal of a password names the workspace** (`tenant` in the answer, so the sign-in page can offer that workspace's single
  sign-on), to anyone who asks with an address that is on its roster, whatever they type as the password. It shows that the address
  is a member of that workspace, as the refusal for a workspace that signs in through webx-control already does.
- **Single sign-on is for the Strapi engine only.**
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
| That single sign-on makes people who are new and takes nobody who exists | `planSsoSignIn` in `lib/cms/signOnRules.ts`; `ssoLogin` and `listedByAnotherWorkspace` in `lib/cms/governance.ts` |
| That public sign-up, Add and a role change make no account for an address another workspace lists | `selfServeSignup`, the Add and the role changes in `lib/cms/governance.ts` (`listedByAnotherWorkspace`, `assertNotAnotherWorkspacesAddress`) |
| That the roster is written one write at a time, as it is then, and read back | `settleRoster` in `lib/cms/governance.ts` |
| That an address that has an account is told as one a roster lists is, and the provider's refusals are counted | `selfServeSignup`, the Add and `ssoLogin` in `lib/cms/governance.ts`; `lib/refusedSignIns.ts`; `app/api/auth/sso/callback/route.ts` |
| That the workspace list is read to its end, by Studio and by the engine | `readWorkspaces`, `readWorkspacesNow` in `lib/cms/governance.ts`; `strapi-cms/src/utils/tenants.ts`, `adminTenantFor` in `strapi-cms/src/utils/custom-role.ts`, `tenantByKey` in `strapi-cms/src/index.ts` |
| That the engine refuses an account no workspace lists, and Studio asks it where it places a person past the first five hundred | `isUnplacedAdmin` in `strapi-cms/src/index.ts`; `engineConfirmsPlacement` in `lib/cms/governance.ts` |
| That a provider's session is its workspace's | `lib/providerSession.ts`, `lib/sealedCookie.ts`, `sessionWorkspace` in `lib/strapi.ts`; `assertSessionIsForPlacement`, `providerSessionEnded`, `sessionIsForAnotherWorkspace` in `lib/cms/governance.ts`; `app/api/auth/sso/callback/route.ts`, `app/api/auth/refresh/route.ts`, `components/SessionKeeper.tsx` |
| That a password meets the engine's rule before anything is made, and an account the engine would not activate is taken back | `passwordProblem` in `lib/cms/genPassword.ts`; `selfServeSignup` and the Add in `lib/cms/governance.ts`; `create` in `lib/cms/strapi.ts` |
| That a person two workspaces list signs in through the one they land in | `ssoLogin` in `lib/cms/governance.ts` |
| Reading and writing the switches; the password check; the sign-in plan; the provider held still and proven per person; the last administrator; who may add and remove people and change a custom role | `webx-studio/lib/cms/governance.ts` (`getSignOnRules`, `saveSignOnRules`, `passwordSignInRequiresSso`, `someWorkspaceRequiresSso`, `passwordSessionEnds`, `ssoLogin`, `providerFingerprint`, `rememberSignedIn`, `saveTenantSsoConfig`, `governed.auth.create`, `governed.auth.remove`, `saveCustomRole`, `deleteCustomRole`, `assignCustomRole`, `forgetSsoCredential`) |
| The one field the rules added to the engine's content model | `content-model/api/sso-credential/sso-credential/schema.json` (`provedWith`, JSON, private) |
| The password sign-in, its second step, the renewal | `webx-studio/app/api/auth/login/route.ts`, `app/api/auth/mfa/verify-login/route.ts`, `app/api/auth/refresh/route.ts` |
| The rules API | `webx-studio/app/api/cms/sso/rules/route.ts` |
| What the Users, Roles and single sign-on screens are told about who may use Add, Remove, the role buttons and Save | `webx-studio/app/api/cms/auth/access/route.ts`, `GET /api/cms/sso` (`mayChange`), `offerOf` in `lib/cms/signOnRules.ts` |
| What the sign-in page says | `webx-studio/components/login/messages.ts`, `useSignIn.ts` |
| Tests: off is unchanged; on is enforced; nobody is locked out; accounts made on and off; who may add, remove, change the provider and change a role; the questions Add asks; a provider's session and its workspace; the count of refused sign-ins; passwords | `webx-studio/tests/sign-on-rules.test.ts`, `tests/provider-session.test.ts`, `tests/identity-people.test.ts` |
| Tests: the engine reads the workspace list to its end and refuses an account no workspace lists | `strapi-cms/tests/tenant-map.test.ts` |
