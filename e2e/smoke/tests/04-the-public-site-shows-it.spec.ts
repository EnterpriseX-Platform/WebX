import { test, expect } from "@playwright/test";
import { PUBLIC_SITE, readState } from "../support/stack";

// Only when the public site has been built against this stack after the article was published, and is being served
// (README.md; the CI job does it between the third spec and this one): the site's home page lists the published article and
// not the draft.
test.skip(!PUBLIC_SITE, "PUBLIC_SITE_URL is not set: build public-site after the article is published, and serve it (README.md)");

test("the public site shows the published article and not the draft", async ({ page }) => {
  const { articles } = readState();
  expect(articles, "the third spec makes the articles this one looks for: run it first").toBeTruthy();

  const response = await page.goto(PUBLIC_SITE + "/");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 3, name: articles!.published })).toBeVisible();
  await expect(page.getByText(articles!.draft)).toHaveCount(0);
});
