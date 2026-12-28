// The list of content types the Content and Field Access screens offer (GET /api/cms/schema) leaves out Studio's own records, which
// governance.isStudioRecordType names (its own cases are in tests/agent-path-scope.test.ts): an editor browsing content sees no agent
// job, audit row, field policy or sign-in record as if it were content.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const route = fs.readFileSync(path.resolve(__dirname, "../app/api/cms/schema/route.ts"), "utf8");

describe("the content type list", () => {
  it("drops Studio's own records from what the engine lists", () => {
    assert.match(route, /import \{ governed, isStudioRecordType \} from "@\/lib\/cms\/governance";/);
    assert.match(route, /\(await governed\.schema\.listContentTypes\(\)\)\.filter\(\(ct\) => !isStudioRecordType\(ct\.uid\)\)/);
  });
});
