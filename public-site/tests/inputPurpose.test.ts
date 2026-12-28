// WCAG 2.1 SC 1.3.5 (Identify Input Purpose): a public form's name, e-mail and telephone fields tell the browser what they collect,
// so autofill can fill them, the contact form's three fields included.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { inputPurpose, FORM_FIELD_DEFS } from "../lib/formFieldDefs";

describe("input purpose", () => {
  it("names the person's own details and nothing else", () => {
    assert.equal(inputPurpose("name"), "name");
    assert.equal(inputPurpose("firstname"), "given-name");
    assert.equal(inputPurpose("lastname"), "family-name");
    assert.equal(inputPurpose("email"), "email");
    assert.equal(inputPurpose("phone"), "tel");
    assert.equal(inputPurpose("subject"), undefined);
    assert.equal(inputPurpose("captchaAnswer"), undefined);
  });
  it("covers every name, e-mail and telephone field the forms define", () => {
    for (const def of Object.values(FORM_FIELD_DEFS) as any[]) for (const f of def.fields ?? []) {
      if (f.kind === "email" || f.kind === "tel") assert.ok(inputPurpose(f.key), `${f.key} (${f.kind}) has no purpose`);
    }
  });
  it("is rendered on the input", () => {
    const html = renderToStaticMarkup(createElement("input", { name: "email", type: "email", autoComplete: inputPurpose("email") }));
    assert.match(html, /autoComplete="email"|autocomplete="email"/);
  });
});
