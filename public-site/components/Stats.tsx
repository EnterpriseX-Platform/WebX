import { Icon } from "./IconSprite";
import { edition } from "@/lib/edition";

// The figures band of the built-in template's home page: static, as the original site's was (its script only animated
// the count-up; the CMS has no source for the figures). They come from the edition (lib/edition.ts); an edition
// without any has no band.
export default function Stats() {
  if (!edition.stats.length) return null;
  return (
    <section className="stats-band" aria-label="สถิติการให้บริการ">
      <div className="wrap">
        {edition.stats.map((s) => (
          <div className="stat-item" key={s.label}>
            <span className="ic" aria-hidden="true"><Icon id={s.icon} size="lg" /></span>
            <div className="stat-body">
              <b className="stat-num">{s.value}</b>
              <span className="stat-label">{s.label}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
