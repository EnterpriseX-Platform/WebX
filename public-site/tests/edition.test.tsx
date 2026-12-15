// The built-in template shows what the edition says (lib/edition.ts) where the CMS gives it nothing, and makes nothing up
// where the edition has nothing. Each check asks the edition, so the same tests hold in every edition.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import Awards from "@/components/Awards";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import Hero from "@/components/Hero";
import Stats from "@/components/Stats";
import VideoChannel from "@/components/VideoChannel";
import NewsPanels from "@/components/NewsPanels";
import { edition, textOf } from "@/lib/edition";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

test("the sections of the home page name themselves as the edition says", () => {
  const awards = renderToStaticMarkup(<Awards items={[{ name: "N", documentId: "a1" }]} />);
  assert.ok(awards.includes(">" + esc(textOf("awards.title")) + "</h2>"));
  assert.equal(awards.includes('class="aud-eyebrow"'), textOf("awards.eyebrow") !== "", "an eyebrow only where the edition has one");
  assert.equal(awards.includes('class="aud-sub"'), textOf("awards.subtitle") !== "");

  const videos = renderToStaticMarkup(<VideoChannel items={[{ title: "T", documentId: "v1" }]} />);
  assert.ok(videos.includes(">" + esc(textOf("video-channel.title")) + "</h2>"));

  const news = renderToStaticMarkup(<NewsPanels articles={[{ kind: "news", title: "A", documentId: "n1" }]} />);
  assert.ok(news.includes(">" + esc(textOf("news-panel.newsTabLabel")) + "</button>"));

  assert.equal(renderToStaticMarkup(<Awards items={[]} />), "", "nothing to show, nothing drawn");
});

test("a workspace with no logo of its own gets the edition's, in the header and the footer", () => {
  const tenant = { key: "acme", name: "Acme" };
  assert.ok(renderToStaticMarkup(<Header tenant={tenant} logoAlt="Acme" locale="th" />).includes(`src="${edition.logo}"`));
  assert.ok(renderToStaticMarkup(<Footer tenant={tenant} locale="th" />).includes(`src="${edition.logo}"`));
  const own = { ...tenant, brand: { logoUrl: "/own.png" } };
  assert.ok(renderToStaticMarkup(<Header tenant={own} logoAlt="Acme" locale="th" />).includes('src="/own.png"'));
});

test("the hero and the figures band: the CMS first, then the edition, and no made-up words without one", () => {
  const bare = renderToStaticMarkup(<Hero home={{}} title="Acme" />);
  assert.ok(bare.includes("Acme") === !edition.hero?.headingLine1, "the workspace's own name stands in where the edition has no heading");
  assert.equal(bare.includes('class="hero-search"'), edition.hero !== null, "a search box only where the edition has hero defaults");
  assert.equal((bare.match(/class="hero-slide/g) || []).length, edition.hero?.slides.length ?? 0);

  const own = renderToStaticMarkup(<Hero home={{ hero: { kicker: "K", headingLine1: "Line", headingAccent: "Accent", lead: "Lead" } }} title="Acme" />);
  for (const word of ["K", "Line", "Accent", "Lead"]) assert.ok(own.includes(">" + word) || own.includes(" " + word + "<"), word);
  assert.ok(!own.includes("Acme"), "what the CMS gives wins over the name");

  const stats = renderToStaticMarkup(<Stats />);
  assert.equal(stats === "", edition.stats.length === 0);
  assert.equal((stats.match(/class="stat-item"/g) || []).length, edition.stats.length);
});
