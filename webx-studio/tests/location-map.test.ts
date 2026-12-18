// The location map preview's own logic (lib/locationMap.ts): which entries get a marker, when the map is drawn again, what a popup says.
// Leaflet itself is not run here (it needs a browser); components/blockPreview/LocationMapPreview.tsx only hands these results to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapPoints, mapSignature, popupLines } from "../lib/locationMap";

test("an entry has a place when both coordinates are finite numbers, and 0 is a place", () => {
  const points = mapPoints([
    { name: "north", lat: 13.75, lng: 100.5 },
    { name: "no longitude", lat: 13.75 },
    { name: "no coordinates" },
    { name: "text", lat: "13.75" as unknown as number, lng: "100.5" as unknown as number },
    { name: "not a number", lat: NaN, lng: 100.5 },
    { name: "infinite", lat: 13.75, lng: Infinity },
    { name: "equator", lat: 0, lng: 0 },
  ]);
  assert.deepEqual(points.map((p) => p.name), ["north", "equator"]);
});

test("no entries, and a list that is not a list, are no places", () => {
  assert.deepEqual(mapPoints([]), []);
  assert.deepEqual(mapPoints(undefined), []);
  assert.deepEqual(mapPoints(null), []);
  assert.deepEqual(mapPoints({ name: "x", lat: 1, lng: 2 } as never), []);
  assert.deepEqual(mapPoints([null as never, undefined as never, { lat: 1, lng: 2 }]).length, 1, "an empty slot in the list is skipped, not a crash");
});

test("the signature is the same for the same places and changes with a place or a word in a popup", () => {
  const a = { documentId: "a", name: "A", lat: 1, lng: 2, address: "1 Road", phone: "123" };
  const b = { documentId: "b", name: "B", lat: 3, lng: 4 };
  const base = mapSignature(mapPoints([a, b]));
  assert.equal(mapSignature(mapPoints([{ ...a }, { ...b }])), base, "the same entries in a new array");
  assert.notEqual(mapSignature(mapPoints([a])), base, "a place less");
  assert.notEqual(mapSignature(mapPoints([b, a])), base, "the order is the first place, which centres the map");
  assert.notEqual(mapSignature(mapPoints([{ ...a, lat: 1.5 }, b])), base, "a place moved");
  assert.notEqual(mapSignature(mapPoints([{ ...a, name: "A, renamed" }, b])), base, "a name changed");
  assert.notEqual(mapSignature(mapPoints([{ ...a, address: "2 Road" }, b])), base, "an address changed");
  assert.notEqual(mapSignature(mapPoints([{ ...a, phone: undefined }, b])), base, "a phone number gone");
  assert.equal(mapSignature(mapPoints([{ name: "no place" }])), mapSignature([]), "an entry without a place is not part of it");
});

test("a popup says the name in bold, then the address and the phone number when there are any", () => {
  assert.deepEqual(popupLines({ name: "Acme HQ", address: "1 Example Road", phone: "+66 2 000 0000" }), [
    { tag: "b", text: "Acme HQ" },
    { tag: "div", text: "1 Example Road" },
    { tag: "div", text: "+66 2 000 0000" },
  ]);
  assert.deepEqual(popupLines({ name: "Acme North", address: "2 Example Road" }), [
    { tag: "b", text: "Acme North" },
    { tag: "div", text: "2 Example Road" },
  ]);
  assert.deepEqual(popupLines({ name: "Acme East", phone: "123" }), [
    { tag: "b", text: "Acme East" },
    { tag: "div", text: "123" },
  ]);
  assert.deepEqual(popupLines({}), [{ tag: "b", text: "" }], "a name is always there, empty when the entry has none");
});

test("the words of a popup are returned as they are: they are put in as text, so markup in them stays words", () => {
  const lines = popupLines({ name: "A <b>b</b> & c", address: "<script>x()</script>" });
  assert.equal(lines[0].text, "A <b>b</b> & c");
  assert.equal(lines[1].text, "<script>x()</script>");
});
