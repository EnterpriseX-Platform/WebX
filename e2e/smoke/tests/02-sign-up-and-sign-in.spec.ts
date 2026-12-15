import { test, expect } from "@playwright/test";
import { STUDIO, madeUpWorkspace, writeState } from "../support/stack";

// A made-up company, Acme Industries, signs itself up on Studio's sign-up page (which makes its workspace and its first
// editor, and signs that editor in); the editor then signs out, is refused with a wrong password, and signs in again.
// The next specs use this workspace.
test.describe.configure({ mode: "serial" });

const ws = madeUpWorkspace("Acme Industries", "acme");

test("a company signs up on the sign-up page and is signed in to its own workspace", async ({ page }) => {
  await page.goto(STUDIO + "/signup");
  await page.getByLabel("Organization name", { exact: true }).fill(ws.name);
  await page.getByLabel("Workspace URL key", { exact: true }).fill(ws.key);
  await page.getByLabel("First name", { exact: true }).fill(ws.firstname);
  await page.getByLabel("Last name", { exact: true }).fill(ws.lastname);
  await page.getByLabel("Email", { exact: true }).fill(ws.email);
  await page.getByLabel("Password", { exact: true }).fill(ws.password);
  await page.getByRole("button", { name: /Create workspace/ }).click();

  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
  // the avatar in the frame is titled with the signed-in person's address
  await expect(page.locator(".avatar")).toHaveAttribute("title", ws.email);
  // a new workspace has none of the articles an earlier run published
  writeState({ workspace: ws, articles: undefined });
});

test("the editor signs in again: a wrong password is refused, the right one is let in, and signing out ends the session", async ({ page }) => {
  await page.goto(STUDIO + "/login");
  await page.getByLabel("Email", { exact: true }).fill(ws.email);

  await page.getByLabel("Password", { exact: true }).fill(ws.password + "-wrong");
  await page.getByRole("button", { name: /Sign in/ }).click();
  await expect(page.locator(".auth-err")).toHaveText("Invalid email or password");
  await expect(page).toHaveURL(/\/login/);

  await page.getByLabel("Password", { exact: true }).fill(ws.password);
  await page.getByRole("button", { name: /Sign in/ }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
  await expect(page.locator(".avatar")).toHaveAttribute("title", ws.email);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto(STUDIO + "/dashboard");
  await expect(page).toHaveURL(/\/login/);
});
