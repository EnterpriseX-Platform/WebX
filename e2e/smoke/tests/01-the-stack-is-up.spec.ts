import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { STUDIO, STRAPI } from "../support/stack";

// The two services a person meets first answer, and a visitor who opens Studio is taken to its sign-in page, which loads.
// Strapi's own /_health is not asked: Strapi's admin gate (MFA_ENABLED, on unless the .env turns it off) answers every address
// outside /api and /uploads with 401 until a person has passed it, /_health included.
test.describe("The stack is up", () => {
  test("Strapi's content API answers a visitor, and a workspace that does not exist holds nothing", async ({ request }) => {
    const r = await request.get(`${STRAPI}/api/articles?tenant=nobody-${randomBytes(3).toString("hex")}`);
    expect(r.status()).toBe(200);
    expect((await r.json()).data).toEqual([]);
  });

  test("Strapi's admin API refuses a caller who has not signed in", async ({ request }) => {
    const r = await request.get(STRAPI + "/content-manager/collection-types/api::article.article");
    expect(r.status()).toBe(401);
  });

  test("Studio takes a visitor to its sign-in page, which loads with no error", async ({ page }) => {
    // Studio's own requests only: its sign-in page also asks Google Fonts, which a machine with no internet cannot reach. The
    // browser's own request for a favicon, which Studio has none of, is logged as a failed resource too ("Failed to load
    // resource", with no address), and is no fault; a failed request of the page itself is caught by the two handlers below.
    const own = (url: string) => new URL(url).origin === new URL(STUDIO).origin;
    const wrong: string[] = [];
    page.on("pageerror", (e) => wrong.push("script error: " + e.message));
    page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) wrong.push("console: " + m.text()); });
    page.on("requestfailed", (r) => { if (own(r.url())) wrong.push("request failed: " + r.url()); });
    page.on("response", (r) => { if (own(r.url()) && r.status() >= 400) wrong.push(`${r.status()} ${r.url()}`); });

    await page.goto(STUDIO + "/");
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("heading", { name: /WebX\s*Studio/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Strapi" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Sign in/ })).toBeEnabled();
    expect(wrong).toEqual([]);
  });

  test("a page that needs a session sends a visitor to sign in first", async ({ page }) => {
    await page.goto(STUDIO + "/content");
    await expect(page).toHaveURL(/\/login/);
  });
});
