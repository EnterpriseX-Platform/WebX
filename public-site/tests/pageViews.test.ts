// The public site's page-view beacon (lib/pageViews.ts, components/PageViewBeacon.tsx): off unless a build switches it on, one request for
// each page load, nothing at all for a visitor who asks not to be tracked, and nothing in the request but a page load. The browser is
// handed in as plain objects, so none of this needs one. Every workspace key below is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  asksNotToBeCounted, beaconUrl, countThisLoad, PAGE_VIEWS_ON, tenantOfPath, type Counting, type Facts, type Load,
} from "@/lib/pageViews";

const ROOT = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
/** A source file without its comments, so a pattern reads the code and not the words about it. */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/[ \t]\/\/ .*$/gm, "");

const CONTROL = "https://control.example.org";

/** One page load, with everything it needs: what was sent is what `send` was given. */
function load(over: Partial<Counting> = {}) {
  const sent: string[] = [];
  const parts: Counting = {
    on: true, control: CONTROL, pathname: "/acme/about", rootTenant: "acme", facts: { navigator: { doNotTrack: null, globalPrivacyControl: false }, window: {} },
    document: { prerendering: false, addEventListener() { throw new Error("nothing to wait for"); } },
    send: (url) => { sent.push(url); }, ...over,
  };
  const fresh = (): Load => ({ done: false });
  return { sent, parts, fresh };
}

test("it is off unless the build says on: with nothing set the page sends nothing", () => {
  assert.equal(PAGE_VIEWS_ON, false, "the tests run with no PUBLIC_PAGE_VIEWS: the default is off");
  const a = load({ on: false });
  assert.equal(countThisLoad(a.parts, a.fresh()), "off");
  assert.deepEqual(a.sent, []);
  const b = load({ control: "" });
  assert.equal(countThisLoad(b.parts, b.fresh()), "off", "on, but with no control plane to report to: off");
  assert.deepEqual(b.sent, []);
});

test("one page load is one request, to the control plane's route, with the workspace's key and nothing else in it", () => {
  const a = load();
  assert.equal(countThisLoad(a.parts, a.fresh()), "counted");
  assert.deepEqual(a.sent, [CONTROL + "/api/page-views?tenant=acme"]);
  const url = new URL(a.sent[0]);
  assert.deepEqual([...url.searchParams.keys()], ["tenant"]);
  assert.equal(url.hash, "");
});

test("the page's own path is not in the request: only the workspace's key is", () => {
  const a = load({ pathname: "/acme/news/a-private-title-2026" });
  countThisLoad(a.parts, a.fresh());
  assert.equal(a.sent.length, 1);
  assert.ok(!a.sent[0].includes("private") && !a.sent[0].includes("news") && !a.sent[0].includes("2026"), a.sent[0]);
});

test("a document is reported once: a second call for the same page, such as React's development mode makes, sends nothing", () => {
  const a = load();
  const doc = a.fresh();
  assert.equal(countThisLoad(a.parts, doc), "counted");
  assert.equal(countThisLoad(a.parts, doc), "already");
  assert.equal(countThisLoad({ ...a.parts, pathname: "/acme/contact" }, doc), "already", "nor does moving to another path of the same document");
  assert.equal(a.sent.length, 1);
  assert.equal(countThisLoad(a.parts, a.fresh()), "counted", "the next page load is a new document, and is reported");
  assert.equal(a.sent.length, 2);
});

test("a visitor who has asked not to be tracked is not reported: nothing is sent, and what is asked of the browser is only that", () => {
  const asking: Facts[] = [
    { navigator: { doNotTrack: "1" } },
    { navigator: { doNotTrack: "yes" } },
    { navigator: { msDoNotTrack: "1" } },
    { window: { doNotTrack: "1" } },
    { navigator: { globalPrivacyControl: true } },
    { window: { globalPrivacyControl: true } },
    { navigator: { doNotTrack: "1", globalPrivacyControl: true } },
  ];
  for (const facts of asking) {
    const a = load({ facts });
    assert.equal(countThisLoad(a.parts, a.fresh()), "declined", JSON.stringify(facts));
    assert.deepEqual(a.sent, [], JSON.stringify(facts));
  }
});

test("a visitor who has not asked is reported: 0, unspecified, nothing, and a GPC that is not true all say so", () => {
  const not: Facts[] = [
    {}, { navigator: null, window: null }, { navigator: {} },
    { navigator: { doNotTrack: "0" } },
    { navigator: { doNotTrack: "unspecified" } },
    { navigator: { doNotTrack: null, globalPrivacyControl: false } },
    { navigator: { doNotTrack: 1 } },
    { navigator: { globalPrivacyControl: "true" } },
    { window: { doNotTrack: "no" } },
  ];
  for (const facts of not) {
    assert.equal(asksNotToBeCounted(facts), false, JSON.stringify(facts));
    const a = load({ facts });
    assert.equal(countThisLoad(a.parts, a.fresh()), "counted", JSON.stringify(facts));
  }
});

test("a browser that cannot be asked is treated as one that said yes: nothing is sent", () => {
  const broken: Facts = { navigator: { get doNotTrack(): string { throw new Error("not for you"); } } };
  assert.equal(asksNotToBeCounted(broken), true);
  const a = load({ facts: broken });
  assert.equal(countThisLoad(a.parts, a.fresh()), "declined");
  assert.deepEqual(a.sent, []);
});

test("a page the browser only drew ahead of time is reported when it is opened, once, and not before", () => {
  const listeners: { type: string; fn: () => void; options: { once: boolean } }[] = [];
  const a = load({ document: { prerendering: true, addEventListener: (type, fn, options) => { listeners.push({ type, fn, options }); } } });
  const doc = a.fresh();
  assert.equal(countThisLoad(a.parts, doc), "waiting");
  assert.deepEqual(a.sent, [], "drawn, not yet opened: nothing sent");
  assert.equal(countThisLoad(a.parts, doc), "already", "and asking again does not wait twice");
  assert.equal(listeners.length, 1);
  assert.deepEqual([listeners[0].type, listeners[0].options], ["prerenderingchange", { once: true }]);
  listeners[0].fn();
  assert.deepEqual(a.sent, [CONTROL + "/api/page-views?tenant=acme"]);
});

test("a visitor who asks not to be tracked is not reported from a page drawn ahead of time either", () => {
  let waited = 0;
  const a = load({ facts: { navigator: { doNotTrack: "1" } }, document: { prerendering: true, addEventListener: () => { waited++; } } });
  assert.equal(countThisLoad(a.parts, a.fresh()), "declined");
  assert.equal(waited, 0, "not even a wait is set up");
  assert.deepEqual(a.sent, []);
});

test("the workspace is the page's first segment, after the English prefix, else the one at the root of the site", () => {
  const cases: [string, string, string][] = [
    ["/", "acme", "acme"],
    ["", "acme", "acme"],
    ["/en", "acme", "acme"],
    ["/en/", "acme", "acme"],
    ["/globex", "acme", "globex"],
    ["/globex/about", "acme", "globex"],
    ["/en/globex", "acme", "globex"],
    ["/en/globex/news/a-story", "acme", "globex"],
    ["/acme/", "acme", "acme"],
    ["/", "", ""],
    ["/en", "", ""],
    ["/umbrella/search-index.json", "", "umbrella"],
  ];
  for (const [pathname, root, want] of cases) assert.equal(tenantOfPath(pathname, root), want, pathname + " (root " + JSON.stringify(root) + ")");
});

test("the request goes to the control plane's route with the key written safely, and nowhere when there is no control plane", () => {
  assert.equal(beaconUrl(CONTROL, "acme"), CONTROL + "/api/page-views?tenant=acme");
  assert.equal(beaconUrl(CONTROL + "/", "acme"), CONTROL + "/api/page-views?tenant=acme", "one slash too many is dropped");
  assert.equal(beaconUrl("https://ops.example.org/control", "hooli"), "https://ops.example.org/control/api/page-views?tenant=hooli");
  assert.equal(beaconUrl(CONTROL, ""), CONTROL + "/api/page-views", "no workspace named: the control plane files it under its first");
  assert.equal(beaconUrl(CONTROL, "a&b=c d/é"), CONTROL + "/api/page-views?tenant=a%26b%3Dc%20d%2F%C3%A9", "a key is data, not part of the address");
  assert.equal(beaconUrl("", "acme"), "");
  assert.equal(beaconUrl("/", "acme"), "");
});

test("the beacon draws nothing and sends one bare POST: no body, no header, no cookie, no address of the page, no way to tell visitors apart", () => {
  const beacon = read("components", "PageViewBeacon.tsx");
  const fn = code(beacon);
  assert.match(beacon, /^"use client";$/m);
  assert.equal((fn.match(/\bfetch\(/g) ?? []).length, 1, "one request, made in one place");
  const options = /fetch\(url, (\{[^}]*\})\)/.exec(fn)?.[1] ?? "";
  assert.match(options, /method: "POST"/);
  assert.match(options, /credentials: "omit"/, "no cookie goes with it, whatever the browser holds for that address");
  assert.match(options, /keepalive: true/);
  assert.match(options, /referrerPolicy: "origin"/, "the page's address is cut back to its origin, whatever the page's own policy");
  assert.match(options, /mode: "no-cors"/);
  assert.ok(!/\b(body|headers)\b/.test(options), "no body and no header of its own: " + options);
  assert.ok(!/\bsendBeacon\b/.test(fn), "sendBeacon sends cookies; this does not");
  assert.match(fn, /return null;/);
  // nothing about the visitor is read, here or in the rules
  for (const file of [fn, code(read("lib", "pageViews.ts"))]) {
    assert.ok(!/\b(cookie|localStorage|sessionStorage|userAgent|document\.referrer|location|screen|innerWidth|languages?|timezone|randomUUID|Math\.random|canvas|fingerprint|getRandomValues)\b/i.test(file), "reads nothing about the visitor");
  }
});

test("it is mounted once, in the root layout, and switched on by one build setting that next.config.mjs hands to the browser's code", () => {
  const layout = read("app", "layout.tsx");
  assert.equal((layout.match(/<PageViewBeacon \/>/g) ?? []).length, 1);
  assert.match(layout, /^import PageViewBeacon from "@\/components\/PageViewBeacon";$/m);
  const config = read("next.config.mjs");
  assert.match(config, /PUBLIC_PAGE_VIEWS: publicPageViews\(process\.env\),/);
  assert.equal((code(read("lib", "pageViews.ts")).match(/process\.env\.PUBLIC_PAGE_VIEWS/g) ?? []).length, 1, "the setting is read in one place");
  assert.match(read("lib", "pageViews.ts"), /export const PAGE_VIEWS_ON: boolean = process\.env\.PUBLIC_PAGE_VIEWS === "on";/);
  assert.match(read(".env.example"), /^PUBLIC_PAGE_VIEWS=$/m, "documented, and empty in the example");
});
