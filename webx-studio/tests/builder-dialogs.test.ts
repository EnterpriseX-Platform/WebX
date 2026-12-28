// The page builder's dialogs: Manage block types, Manage icons, Schedule, A/B test, Save as template, Manage templates, and the
// history drawer. Each says it is a dialog, and no animation moves one off the transform that centres it: an entrance animation that
// sets `transform` replaces the centring one while it runs (for good, with a fill mode), and the dialog would open with its corner in
// the middle of the window. What the Enterprise stylesheet does is in tests/enterprise/edition.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { shifts, transformFights } from "./helpers/css-motion";

const ROOT = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");

describe("the page builder's dialogs", () => {
  it("each say they are a modal dialog, with a name", () => {
    let seen = 0;
    for (const file of ["components/BlockTypeEditor.tsx", "components/IconManager.tsx", "components/VisualBuilder.tsx"]) {
      for (const m of read(file).matchAll(/<div className="(bt-modal|vb-sched[^"]*|vb-drawer)"([^>]*)>/g)) {
        seen++;
        assert.match(m[2], /\brole="dialog"/, file + ": " + m[1]);
        assert.match(m[2], /\baria-modal="true"/, file + ": " + m[1]);
        assert.match(m[2], /\baria-label=\{t\("[\w.]+"\)\}/, file + ": " + m[1]);
      }
    }
    // two in the block and icon editors; four small ones and the history drawer in the builder
    assert.equal(seen, 7);
  });

  it("are not moved off the transform that centres them by an animation of Studio's stylesheet", () => {
    assert.deepEqual(transformFights(read("app/globals.css")), []);
  });
});

describe("reading what an animation does to a centring transform", () => {
  it("reads the shifts of translate, translateX and translateY", () => {
    assert.deepEqual(shifts("translateX(-50%)"), { x: "-50%" });
    assert.deepEqual(shifts("translate(-50%, -50%)"), { x: "-50%", y: "-50%" });
    assert.deepEqual(shifts("translate(-50%,10px) scale(.98)"), { x: "-50%", y: "10px" });
    assert.deepEqual(shifts("translateY(6px) scale(.985)"), { y: "6px" });
    assert.deepEqual(shifts("none"), {});
  });

  it("finds the small dialogs' slide-in as it was, and lets an animation that keeps the centring pass", () => {
    const was = ".vb-sched{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);animation:drwin .2s ease}"
      + "@keyframes drwin{from{transform:translateX(20px);opacity:.6}to{transform:none;opacity:1}}";
    // from: x is 20px, not -50%; y is missing. to: both missing.
    assert.equal(transformFights(was).length, 4);
    const now = was.replace("@keyframes drwin{from{transform:translateX(20px);opacity:.6}to{transform:none;opacity:1}}",
      "@keyframes drwin{from{translate:20px 0;opacity:.6}to{translate:none;opacity:1}}");
    assert.deepEqual(transformFights(now), []);
    const palette = ".cmdk{position:fixed;left:50%;transform:translateX(-50%);animation:cmdk-in .18s ease}"
      + "@keyframes cmdk-in{from{opacity:0;transform:translateX(-50%) scale(.97)}to{opacity:1;transform:translateX(-50%) scale(1)}}";
    assert.deepEqual(transformFights(palette), []);
  });
});
