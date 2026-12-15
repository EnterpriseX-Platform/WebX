import { Icon } from "./IconSprite";
import { mediaUrl } from "@/lib/cms";
import { edition } from "@/lib/edition";

// The hero of the built-in template's home page where a workspace has no `home-blocks` page. What the CMS leaves empty
// comes from the edition's defaults (lib/edition.ts); an edition with none shows only what the CMS has, under the
// workspace's own name (`title`).
export default function Hero({ home, title }: { home: any; title?: string }) {
  const h = home?.hero || {};
  const d = edition.hero;
  const slides: any[] = h.slides || [];
  const kicker = h.kicker || d?.kicker;
  const line1 = h.headingLine1 || d?.headingLine1 || title;
  const accent = h.headingAccent || d?.headingAccent;
  const lead = h.lead || d?.lead;
  return (
    <section className="home-hero" aria-labelledby="hero-h">
      <div className="hero-bg" aria-hidden="true">
        {slides.length ? (
          slides.map((s, i) => (
            <div key={i} className={"hero-slide" + (i === 0 ? " is-active" : "")} style={{ backgroundImage: `url('${mediaUrl(s)}')` }} />
          ))
        ) : (
          (d?.slides || []).map((src, i) => (
            <div key={i} className={"hero-slide" + (i === 0 ? " is-active" : "")} style={{ backgroundImage: `url('${src}')` }} />
          ))
        )}
      </div>
      <div className="hero-overlay" aria-hidden="true" />
      <div className="wrap">
        {kicker && <span className="hero-kicker"><Icon id="i-shield" /> {kicker}</span>}
        <h1 id="hero-h">
          {line1}
          {accent && <><br /><span className="accent">{accent}</span></>}
        </h1>
        {lead && <p className="lead">{lead}</p>}
        {d && (
          <>
            <form className="hero-search" role="search" action="/search" method="get">
              <span className="ic" aria-hidden="true"><Icon id="i-search" size="lg" /></span>
              <label htmlFor="q" className="visually-hidden">ค้นหาบริการ เอกสาร หรือถาม AI</label>
              <input id="q" name="q" type="search" autoComplete="off" placeholder={h.searchPlaceholder || d.searchPlaceholder} />
              <button className="btn btn--primary" type="submit">ค้นหา</button>
            </form>
            <p className="hero-hint"><Icon id="i-spark" /> ขับเคลื่อนด้วย AI Smart Search</p>
          </>
        )}
        {!!(h.popularTags?.length) && (
          <p className="hero-tags" aria-label="ค้นหายอดนิยม">
            <span>ยอดนิยม:</span>
            {h.popularTags.map((t: any, i: number) => <a key={i} href={t.url || "#"}>{t.label}</a>)}
          </p>
        )}
      </div>
    </section>
  );
}
