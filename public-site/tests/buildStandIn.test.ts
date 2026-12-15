// scripts/build-with-stand-in.mjs: the stand-in for the CMS that the build check (the public workflow, community/prove.mjs) uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answer, BUILDS, WORKSPACE } from "../scripts/build-with-stand-in.mjs";

test("the stand-in CMS lists no workspace or one made-up one, and every content type is an empty list", () => {
  const fresh = answer(false, "/api/tenants/keys?x=1");
  assert.deepEqual([fresh.status, fresh.body], [200, { data: [] }]);
  assert.deepEqual(answer(true, "/api/tenants/keys").body, { data: [{ key: "acme" }] });

  const one: any = answer(true, "/api/tenants/resolve?tenant=acme&locale=th");
  assert.equal(one.status, 200);
  assert.equal(one.body.data.key, WORKSPACE.key);
  assert.equal(one.body.data.brand.orgName.en, "Acme Co.");

  // A key it has not got is the CMS's own 404 NotFoundError (the "_" placeholder pages ask for one), as is any key in a fresh install.
  for (const [withWorkspace, url] of [[true, "/api/tenants/resolve?tenant=_&locale=th"], [false, "/api/tenants/resolve?tenant=acme&locale=th"]] as const) {
    const none: any = answer(withWorkspace, url);
    assert.equal(none.status, 404, url);
    assert.equal(none.body.error.name, "NotFoundError");
  }

  const rows: any = answer(true, "/api/pages?filters[slug][$eq]=about&tenant=acme&locale=th");
  assert.deepEqual([rows.status, rows.body.data], [200, []]);
});

test("the two builds the check runs: a fresh install and one workspace, each judged by the pages it leaves", () => {
  assert.deepEqual(BUILDS.map((b) => b.withWorkspace), [false, true]);
  const [fresh, one] = BUILDS;
  assert.ok(fresh.hasNot.includes("acme.html") && !one.hasNot.length);
  assert.ok(one.has.includes("acme.html") && one.has.includes("en/acme.html"));
  assert.ok(fresh.has.includes("index.html") && one.has.includes("index.html"), "the home page is there in both");
});
