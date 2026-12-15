import { test, expect, type Locator } from "@playwright/test";
import { STUDIO, madeUpWorkspace, signUp, signedIn, theWorkspace, titlesAVisitorGets, writeState, type Workspace } from "../support/stack";

// The editor of the made-up company creates an article in Studio and publishes it, and saves a second one without publishing.
// A visitor, who is nobody signed in, asks Strapi for the workspace's articles: they get the published one and not the draft,
// and another made-up company's workspace does not hold it.
test.describe.configure({ mode: "serial" });

const mark = "smoke" + Date.now().toString(36);
const articles = { mark, published: `${mark} Acme opens a second plant`, draft: `${mark} Acme plans for next year` };
let ws: Workspace;

test.beforeAll(async ({ browser }) => {
  ws = await theWorkspace(browser);
});

/**
 * Presses a button of the editor. A save or a publish that went through says so and closes the editor a moment later; one that
 * was refused leaves it open and says why, which is what the error here reports.
 */
async function pressAndWaitForTheEditorToClose(drawer: Locator, button: string) {
  await drawer.getByRole("button", { name: button, exact: true }).click();
  try {
    await expect(drawer).toHaveCount(0, { timeout: 30_000 });
  } catch {
    const said = await drawer.locator(".ovfoot .sp").innerText({ timeout: 2_000 }).catch(() => "(nothing)");
    throw new Error(`"${button}" did not go through: the editor is still open and says "${said}"`);
  }
}

test("the editor creates an article and publishes it, and saves another as a draft", async ({ browser }) => {
  const context = await signedIn(browser, ws);
  const page = await context.newPage();
  const drawer = page.locator(".drawer");

  await page.goto(STUDIO + "/content");
  await expect(page.getByRole("heading", { name: "Content" })).toBeVisible();
  await expect(page.locator(".ctype.on")).toContainText("Article");

  // New entry makes the article and opens it in the editor; Publish saves what is typed, then publishes it.
  await page.getByRole("button", { name: "New entry", exact: true }).click();
  await expect(drawer.getByRole("heading", { name: /Edit Article/ })).toBeVisible();
  await drawer.getByTestId("field-title").fill(articles.published);
  await pressAndWaitForTheEditorToClose(drawer, "Publish");

  // The second one is only saved.
  await page.getByRole("button", { name: "New entry", exact: true }).click();
  await expect(drawer.getByRole("heading", { name: /Edit Article/ })).toBeVisible();
  await drawer.getByTestId("field-title").fill(articles.draft);
  await pressAndWaitForTheEditorToClose(drawer, "Save draft");

  // The list says which is which.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.locator("tr.row").filter({ hasText: articles.published }).locator(".badge")).toContainText("Published");
  await expect(page.locator("tr.row").filter({ hasText: articles.draft }).locator(".badge")).toContainText("Draft");
  writeState({ articles });
  await context.close();
});

test("a visitor gets the published article from Strapi, and not the draft", async ({ request }) => {
  expect(await titlesAVisitorGets(request, ws.key, mark)).toEqual([articles.published]);
  // asking for drafts by name gets the same
  expect(await titlesAVisitorGets(request, ws.key, mark, "&status=draft")).toEqual([articles.published]);
});

test("another company's workspace does not hold it", async ({ browser, request }) => {
  const other = madeUpWorkspace("Globex Corporation", "globex");
  const context = await browser.newContext();
  try { await signUp(context.request, other); } finally { await context.close(); }
  expect(await titlesAVisitorGets(request, other.key, mark)).toEqual([]);
});
