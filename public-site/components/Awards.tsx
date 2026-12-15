import { Icon } from "./IconSprite";
import { mediaUrl } from "@/lib/cms";
import { textOf } from "@/lib/edition";

export default function Awards({ items }: { items: any[] }) {
  if (!items?.length) return null;
  const eyebrow = textOf("awards.eyebrow");
  const subtitle = textOf("awards.subtitle");
  return (
    <section className="auditorium" aria-labelledby="aud-h">
      <div className="aud-inner">
        <div className="aud-head">
          {eyebrow && <span className="aud-eyebrow">{eyebrow}</span>}
          <h2 id="aud-h" className="aud-title">{textOf("awards.title")}</h2>
          {subtitle && <p className="aud-sub">{subtitle}</p>}
        </div>
        <div className="awards">
          {items.map((w, i) => {
            const img = mediaUrl(w.image);
            return (
              <article className="award" key={w.documentId || i}>
                <div className="award-stage">
                  <span className="award-spot" aria-hidden="true" />
                  {img ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="award-img" src={img} alt={w.name} loading="lazy" />
                  ) : (
                    <span className="award-ph" aria-hidden="true"><Icon id="i-trophy" /></span>
                  )}
                </div>
                <div className="award-info">
                  <b className="award-name">{w.name}</b>
                  <span className="award-cat">{w.categoryText || ""}</span>
                  <span className="award-year">{w.year || ""}</span>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
