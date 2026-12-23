# Page views: one total for each workspace and day

Status: built, and **off**. A site counts nothing until its own build switches the counter on (section 2), and nothing in WebX
switches it on for any site. A site that never does sends nothing to the control plane.

A public site built with the counter on reports each page load to the control plane (`webx-control`), which adds one to that
workspace's total for the day. The total is all it keeps. This page says what that means, what is stored and what is not, who is
not counted, and what the figure can and cannot tell you. The routes and their tests are in `webx-control/src/page_views.rs`.

## 1. What is counted

**One page load is one view.** Opening a page, reloading it, and going to another page of the site are each a load, so each is
one view. It is a count of page loads and not of people: the same person loading ten pages is ten, and nothing in what is kept can
tell one visitor from another, so there are no visitors, sessions or "unique" figures to read from it.

- A page the browser only draws ahead of time (it guesses the visitor will open it) is counted when the visitor opens it, in
  browsers that tell the page so; a page the browser restores from its back and forward cache is not counted again, since none of
  its scripts run again.
- Crawlers and preview services that run a page's scripts are counted like anyone else. Ones that do not run scripts are not seen.
- A visitor whose browser blocks scripts or requests to the control plane is not counted.
- **Anyone can add to the counter.** The route is public, as a visitor's own browser has to reach it, and the limit of section 5
  only slows one address down. Treat the figure as an indication of how much a site is used, never as proof.

**The day is a UTC day**, which begins at 07:00 in Thailand. A site's first day is a part of a day, and counting begins the day
its beacon is first opened: nothing is counted back from before, and nothing is imported from anywhere. A day on which nothing was
counted has no row, so a reader of the totals sees no figure for it, which is not the same as 0.

## 2. Switching it on, and off

For one site, in the environment its build runs in (the public site's `npm run build`; `public-site/.env.example` lists both):

```
PUBLIC_PAGE_VIEWS=on
PUBLIC_CONTROL_URL=https://control.example.org
```

- **`PUBLIC_PAGE_VIEWS` has to be exactly `on`.** Anything else, or nothing, is off: `ON`, `true`, `1` and `yes` do not switch it on.
- `PUBLIC_CONTROL_URL` is the control plane's address as the visitors' browsers reach it. The counter is the control plane's route,
  so the beacon has nowhere to go without it (a CMS has no such route), and with it unset nothing is sent even when the first is `on`.
- Both are read when the site is **built**. Pages already published do not change until the site is built again and published.
- The control plane has to be a version with the route (`POST /api/page-views`). With an older one the request is refused, which
  does the page no harm and counts nothing.
- To switch it off, build the site again without `PUBLIC_PAGE_VIEWS=on`. The totals already kept stay where they are.
- It is one site's setting: switching it on for one site changes no other, and there is no runtime switch to forget.

To see that a built site is counting, open one of its pages with the browser's network tool: there is one `POST` to
`<control plane>/api/page-views?tenant=<workspace key>`, answered `204`. Every load that is made to check it is itself counted.

## 3. What is stored

One table, `page_views`, with one row for each workspace and day:

| Column | Holds |
|---|---|
| `tenant_key` | the workspace's key |
| `day` | the UTC day, `2026-12-14` |
| `views` | how many page loads were counted that day |

**Nothing else is stored**: not the visitor's address, browser or device (the user agent), a cookie, a visitor or session id, the
page's path or address, the page it came from, the language, the time of day, or anything else the request carried. The page does not
send the path or any of that, and the control plane keeps none of what a request carries: a test sends one loaded with a user agent,
cookie, referrer, language, forwarding address and a body, and finds none of it in the database file. Another test fails if the table
ever gains a column. The request has no body, and the control plane does not read one.

What the control plane does look at, and how long it keeps it:

- The caller's address, only to count how many loads one address makes in a minute (the limit of section 5). That count is held in
  the service's memory, is not written to the database or to a log by the service, and is gone when it restarts.
- Whether the request says Do Not Track or Global Privacy Control (section 4), and the workspace's key in the address.

A web server, proxy or hosting service in front of the control plane keeps its own access log. Those logs are your own
infrastructure's, outside this feature, and hold what they hold.

## 4. Who is not counted

- A visitor whose browser sends Do Not Track (`1`) or Global Privacy Control: the page sends nothing at all, and if something
  sends a request with `DNT: 1` or `Sec-GPC: 1` anyway, the control plane answers the same `204` and counts nothing (and does not
  even use that request's address for the limit). A browser that cannot be asked is treated as having said yes. Do Not Track set
  to `0` is counted.
- An address over the limit of section 5.
- A workspace that is not registered with the control plane: `404`, counted nowhere. A request that names none is counted for the
  first workspace, as the other routes visitors' browsers call do.

## 5. The route, and its limit

`POST /api/page-views?tenant=<key>`: no sign-in, no body, answers `204` whether or not the load was counted, so a caller cannot
tell. One address may be counted **120 times a minute**; past that the answer is `429`. The limit is the route's own, apart from the
cookie choice's, the search statistics' and the others'. It uses the address your proxy added to `X-Forwarded-For`, so set
`WEBX_TRUSTED_PROXIES` as for the other visitors' routes (`webx-control/README.md`, "Visitors' routes"), or every visitor looks like
the proxy. The request needs no CORS permission to be counted (it asks for no answer), so `WEBX_PUBLIC_SITE_ORIGINS` does not decide
whether a site is counted.

## 6. Reading the totals

```
GET <control plane>/internal/page-views?workspace=acme&from=2026-12-01&to=2026-12-14
Authorization: Bearer <WEBX_CONTROL_SERVICE_TOKEN>
```

```json
[{ "date": "2026-12-13", "views": 412 }, { "date": "2026-12-14", "views": 97 }]
```

- Only the **service token** opens it. The admin token does not, and there is no new secret to keep.
- `from` and `to` are UTC days, both included, written `YYYY-MM-DD`, covering at most 400 days. Both are needed, and no other parameter
  is accepted: a request that is wrong in any of these is a `400` with no figures.
- The answer is a plain list, oldest first, of the days that have a count. A day with nothing counted is not in it.
- `workspace` is the workspace's key; a key that is not registered is a `404`, and naming none gives the first workspace's days.

## 7. Running it

- The table is made, empty, when the control plane starts (`CREATE TABLE IF NOT EXISTS`, on SQLite and on Postgres), and nothing is
  copied into it from anywhere. An existing deployment needs no migration, and taking the feature out leaves the table behind.
- Moving a deployment from SQLite to Postgres with `copy-db` copies the totals with everything else, and counting goes on from them.
- No other part of WebX reads or joins the table.

## 8. Tests

`cargo test` in `webx-control` (the table, the days, Do Not Track, the refusals); `node webx-control/tools/page-views-test.mjs` (the
real control plane over HTTP: counting, fifty loads at once with none lost, the limit, the credential, a restart, and a scan of the
database file for what the requests carried); `npm test` in `public-site` (the beacon: off by default, once for each page, nothing
for a visitor who asks not to be tracked, nothing in the request but a page load).
