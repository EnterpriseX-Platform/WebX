// The rules of a data-update review (lib/dataUpdate.ts): what an Apply writes, in which languages, and when it refuses.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dataUpdateLines, dataUpdateLocales, dataUpdateStale, dataUpdateWrite } from "../lib/dataUpdate";

const rows = [{ country: "THA", year: 2025, score: 0.83 }];
const baseRows = [{ country: "THA", year: 2025, score: 0.8 }];

describe("data-update reviews", () => {
  it("write the rows and the date and source they name, and nothing else", () => {
    assert.deepEqual(dataUpdateWrite({ baseRows, fields: { rows, updatedOn: "2026-12-30", sourceName: "Index 2025", title: "renamed", tenant: 9 } }),
      { rows, updatedOn: "2026-12-30", sourceName: "Index 2025", verified: false });
  });
  it("always write the figures as not yet checked, whatever the proposal says", () => {
    assert.equal(dataUpdateWrite({ baseRows, fields: { rows, verified: true } })?.verified, false);
  });
  it("write nothing without rows", () => {
    assert.equal(dataUpdateWrite({ fields: { updatedOn: "2026-12-30" } }), null);
    assert.equal(dataUpdateWrite({ fields: { rows: "x" } }), null);
    assert.equal(dataUpdateWrite(undefined), null);
  });
  it("write nothing, and are always refused, without the rows the importer compared with", () => {
    assert.equal(dataUpdateWrite({ fields: { rows } }), null);
    assert.equal(dataUpdateStale({}, { rows }), true);
    assert.equal(dataUpdateStale({ baseRows: "x" as any }, { rows }), true);
  });
  it("go into the proposal's languages, once each, and only plausible locale codes", () => {
    assert.deepEqual(dataUpdateLocales({ locales: ["th", "en", "th"] }), ["th", "en"]);
    assert.deepEqual(dataUpdateLocales({ locales: ["../x", "en"] }), ["en"]);
    assert.deepEqual(dataUpdateLocales({}), ["th"]);
  });
  it("are refused when the dataset's rows changed after the importer read them, or the dataset is gone", () => {
    assert.equal(dataUpdateStale({ baseRows: rows }, { rows: [{ score: 0.83, year: 2025, country: "THA" }] }), false);
    assert.equal(dataUpdateStale({ baseRows: rows }, { rows: [{ country: "THA", year: 2025, score: 0.84 }] }), true);
    assert.equal(dataUpdateStale({ baseRows: rows }, null), true);
  });
  it("list what an Apply would write, worked out from the rows, whatever the importer's own account says", () => {
    const p = {
      keys: ["country", "year"],
      baseRows: [{ country: "THA", year: 2025, score: 0.8 }, { country: "THA", year: 2022, score: 0.88 }, { country: "THA", year: 2019, score: 0.7 }],
      fields: { rows: [{ country: "THA", year: 2025, score: 0.83 }, { country: "THA", year: 2022, score: 0.88 }, { country: "THA", year: 2027, score: 0.9 }, { country: "DNK", year: 2027, score: null }] },
      changes: [{ row: { country: "THA", year: 2025 }, field: "score", from: 0.8, to: 0.81 }], added: [],
    };
    assert.deepEqual(dataUpdateLines(p), { lines: ["THA · 2025 · score: 0.8 → 0.83", "+ THA · 2027 · 0.9", "+ DNK · 2027 · –", "− THA · 2019 · 0.7"], more: 0 });
    assert.deepEqual(dataUpdateLines(p, 1), { lines: ["THA · 2025 · score: 0.8 → 0.83"], more: 3 });
  });
  it("compare rows whole when they have no keys, or a key is missing or there twice", () => {
    const p = { baseRows: [{ country: "THA", year: 2025, score: 0.8 }], fields: { rows: [{ year: 2025, score: 0.8, country: "THA" }, { country: "THA", year: 2025, score: 0.83 }] } };
    assert.deepEqual(dataUpdateLines(p).lines, ["+ THA · 2025 · 0.83"]);
    assert.deepEqual(dataUpdateLines({ ...p, keys: ["country", "year"] }).lines, ["+ THA · 2025 · 0.83"]);
    assert.deepEqual(dataUpdateLines({ baseRows: p.baseRows, fields: { rows: [] } }).lines, ["− THA · 2025 · 0.8"]);
  });
});
