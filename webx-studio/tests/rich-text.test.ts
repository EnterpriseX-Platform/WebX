// The rich text's toolbar (components/RichText.tsx) is used by the entry drawer, the full-page editor and the builder. It could not be used from
// the keyboard: the buttons did their work on a mouse press only, they were replaced whenever the page around them was drawn again (so the Tab
// that reached one dropped the keyboard onto the page), and the box itself had no name. This pins the source; the walk in a browser is the proof.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const src = fs.readFileSync(path.resolve(__dirname, "../components/RichText.tsx"), "utf8").replace(/\r\n/g, "\n");
const editor = src.indexOf("export default function RichText");

describe("the rich text's toolbar", () => {
  it("makes its button outside the editor, so that drawing the page again does not replace it under the keyboard", () => {
    const button = src.indexOf("function ToolButton");
    assert.ok(button >= 0 && button < editor, "ToolButton is made at the top of the file");
    assert.doesNotMatch(src.slice(editor), /const B = \(/, "no component is made inside the editor");
  });

  it("works from the keyboard: acts on a click with no pointer behind it, and leaves the click that follows a mouse press alone", () => {
    assert.match(src, /onMouseDown=\{\(e\) => \{ e\.preventDefault\(\); onRun\(\); \}\}/, "the mouse still acts on pressing, keeping the selection");
    assert.match(src, /onClick=\{\(e\) => \{ if \(e\.detail === 0\) onRun\(\); \}\}/);
  });

  it("names the buttons that are only a sign, and the box", () => {
    for (const word of ["rt.bold", "rt.italic", "rt.ul", "rt.ol", "rt.link", "rt.clear"]) assert.ok(src.includes('name={t("' + word + '")}'), word);
    assert.match(src, /role="textbox"/);
    assert.match(src, /aria-multiline="true"/);
    assert.match(src, /aria-label=\{placeholder \|\| undefined\}/);
  });
});
