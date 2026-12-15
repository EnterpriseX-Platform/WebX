// What the smoke specs share: where the stack is, the made-up workspace and person they sign up, and how a spec gets a
// signed-in editor. Nothing here is a secret of the stack: the only password is the one made for the run, for an account
// that lives and dies with the stack's own database.
import { expect, type APIRequestContext, type Browser, type BrowserContext } from "@playwright/test";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const clean = (url: string) => url.replace(/\/+$/, "");

/** Studio, as a person opens it (docker-compose.yml publishes it on port 3000, `WEBX_PORT`). */
export const STUDIO = clean(process.env.WEBX_STUDIO_URL || "http://localhost:3000");
/** Strapi, as a visitor's browser would ask it (docker-compose.yml publishes it on 127.0.0.1, port 1337, `STRAPI_PORT`). */
export const STRAPI = clean(process.env.STRAPI_URL || "http://localhost:1337");
/** The public site, built after the article was published and served; empty when this run has none. */
export const PUBLIC_SITE = clean(process.env.PUBLIC_SITE_URL || "");

export type Workspace = { key: string; name: string; firstname: string; lastname: string; email: string; password: string };
/** What a run published: `mark` is in both titles and in no other article, so a request can ask for exactly these two. */
export type Articles = { mark: string; published: string; draft: string };
type State = { workspace?: Workspace; articles?: Articles };

// One file for the run, written by the first spec and read by the next ones: .state/state.json (ignored by git).
const STATE_FILE = path.resolve(__dirname, "..", ".state", "state.json");

export function readState(): State {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as State; } catch { return {}; }
}
export function writeState(patch: State): void {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readState(), ...patch }, null, 2));
}

/**
 * A company that does not exist and its first editor. The key and the address carry a few random characters, so a stack that
 * already holds an earlier run's workspace does not refuse this one as taken; the password has the lower case, upper case and
 * digit Strapi asks for, and is made for this run.
 */
export function madeUpWorkspace(company: string, base: string): Workspace {
  const id = randomBytes(3).toString("hex");
  return {
    key: `${base}-${id}`, name: company,
    firstname: "Ann", lastname: "Example", email: `ann.${id}@${base}.example`,
    password: `Aa1-${randomBytes(12).toString("hex")}`,
  };
}

/** Signs a workspace up through Studio's own API, the one its sign-up page posts to. The new account is signed in on `request`. */
export async function signUp(request: APIRequestContext, ws: Workspace): Promise<void> {
  const r = await request.post(STUDIO + "/api/auth/signup", {
    data: { orgName: ws.name, key: ws.key, firstname: ws.firstname, lastname: ws.lastname, email: ws.email, password: ws.password },
  });
  expect(r.ok(), `signing "${ws.key}" up answered ${r.status()}: ${await r.text()}`).toBeTruthy();
}

/** The workspace of this run: the one the sign-up spec made, or, for a spec run on its own, a new one signed up now. */
export async function theWorkspace(browser: Browser): Promise<Workspace> {
  const known = readState().workspace;
  if (known) return known;
  const ws = madeUpWorkspace("Acme Industries", "acme");
  const context = await browser.newContext();
  try { await signUp(context.request, ws); } finally { await context.close(); }
  writeState({ workspace: ws });
  return ws;
}

/** A browser context signed in to Studio as the workspace's editor, through the API the sign-in page posts to. */
export async function signedIn(browser: Browser, ws: Workspace): Promise<BrowserContext> {
  const context = await browser.newContext();
  const r = await context.request.post(STUDIO + "/api/auth/login", { data: { email: ws.email, password: ws.password } });
  if (!r.ok()) {
    await context.close();
    throw new Error(`Studio's sign-in as ${ws.email} answered ${r.status()}: ${await r.text()}. A stack that was replaced since the sign-up spec ran has not got this account: delete e2e/smoke/.state and run again.`);
  }
  return context;
}

/** The titles of the articles of one workspace that a visitor (nobody signed in) gets from Strapi, among those whose title holds `mark`. */
export async function titlesAVisitorGets(request: APIRequestContext, key: string, mark: string, more = ""): Promise<string[]> {
  const r = await request.get(`${STRAPI}/api/articles?tenant=${encodeURIComponent(key)}&filters[title][$contains]=${encodeURIComponent(mark)}${more}`);
  expect(r.status(), `Strapi's articles for "${key}" answered ${r.status()}`).toBe(200);
  return ((await r.json()).data ?? []).map((a: { title: string }) => a.title);
}
