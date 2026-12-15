# A browser smoke test of a WebX stack

Four Playwright specs that open Studio of a stack that is already running (Postgres, Strapi and Studio, started with `docker compose up`) and check what a person meets first. Everything in them is made up: the companies (Acme Industries, Globex Corporation), the people, and a password made for each run. They need no demo content, no account of yours and nothing outside the machine.

| Spec | What it checks |
| --- | --- |
| `01-the-stack-is-up` | Strapi's content API answers a visitor, and its admin API refuses one who has not signed in. Studio sends a visitor to its sign-in page, which loads with no script error and no failed request of its own, and sends a visitor who asks for a page that needs a session to the same place. |
| `02-sign-up-and-sign-in` | A company signs up on the sign-up page, which makes its workspace and its first editor and signs the editor in. The editor signs out, is refused with a wrong password, signs in again and signs out. |
| `03-publish-an-article` | The editor makes an article in Content and publishes it, and saves a second one without publishing it. A visitor who asks Strapi for the workspace's articles gets the published one and not the draft. A second company's workspace does not hold it. |
| `04-the-public-site-shows-it` | Skipped unless `PUBLIC_SITE_URL` is set. The home page of the public site, built after the third spec and served, lists the published article and not the draft. |

The specs run in the order of their names, one after the other: the second signs a workspace up, and the next ones use it. A run keeps what it made (the workspace's key, the editor's address and password, the two titles) in `e2e/smoke/.state/`, which git ignores. Run the third spec alone and it signs up a workspace itself.

## Run it

From the top of this repository. Compose reads the `.env` there. `make-env.mjs` writes one with the values of `.env.production.example` and a random value for every variable `docker-compose.yml` requires; it refuses to replace a `.env` that is already there, which may hold somebody's real settings.

```sh
node e2e/smoke/make-env.mjs
docker compose up --detach --build db strapi webx
```

Strapi takes a minute or two to start. The specs run when `http://localhost:1337/api/articles?tenant=ready` and `http://localhost:3000/login` answer (Strapi's own `/_health` is behind its admin gate and answers 401).

Then the specs:

```sh
cd e2e/smoke
npm ci
npx playwright install chromium
npx playwright test
```

`npx playwright install chromium` downloads a browser. To use one that is already installed, set `SMOKE_BROWSER_CHANNEL=chrome` (or `msedge`) instead and skip that line.

| Variable | Default | What it is |
| --- | --- | --- |
| `WEBX_STUDIO_URL` | `http://localhost:3000` | Studio, as a person opens it (`WEBX_PORT` in `.env`). |
| `STRAPI_URL` | `http://localhost:1337` | Strapi, as a visitor's browser asks it (`STRAPI_PORT` in `.env`). |
| `PUBLIC_SITE_URL` | none | The public site; without it the fourth spec is skipped. |
| `SMOKE_BROWSER_CHANNEL` | none | `chrome` or `msedge` to use the installed browser. |

To keep a stack of your own apart from this one, `make-env.mjs` can set variables as it writes: `node e2e/smoke/make-env.mjs --out /path/to/smoke.env --set COMPOSE_PROJECT_NAME=webxsmoke --set WEBX_PORT=13000 --set STRAPI_PORT=14337`, and then `docker compose --env-file /path/to/smoke.env up ...`.

## The public site

The public site is not part of the Compose stack. It reads the CMS when it is built, so it is built after the third spec has published the article, against the running Strapi, and its `out/` folder is served by `serve-out.mjs`, a small static server:

```sh
cd public-site
npm ci
STRAPI_URL=http://localhost:1337 WEBX_DEFAULT_TENANT="$(node -p "require('../e2e/smoke/.state/state.json').workspace.key")" npm run build
node ../e2e/smoke/serve-out.mjs out 8095 &
cd ../e2e/smoke
PUBLIC_SITE_URL=http://localhost:8095 npx playwright test 04
```

`WEBX_DEFAULT_TENANT` makes the made-up company's workspace the one at `/`; the second company's workspace is also in the CMS.

## Good to know

- Studio allows 10 sign-ups and sign-ins from one address in 10 minutes (the counter is in the `webx` container's memory). A run makes five. Run it twice in a row and the second may be refused; `docker compose restart webx` resets the count.
- A stack that was started again with an empty database no longer has the editor the last run signed up. Delete `e2e/smoke/.state` before the next run.
- The stack is made to be thrown away: `docker compose down --volumes` removes it and its database. The values in the `.env` that `make-env.mjs` wrote are for this stack only.
- The public repository's workflow has a `smoke` job that runs all of this on every push.
