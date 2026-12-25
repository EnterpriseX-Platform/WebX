/**
 * ab-event controller — public create is rate-limited + field-sanitized
 */
import { factories } from "@strapi/strapi";
import { countKey } from "../../../utils/client-address";
import { windowCount } from "../../../utils/window-count";

const counts = windowCount(120, 60_000); // 120 events / minute / IP (an IPv6 one by its /64)

export default factories.createCoreController("api::ab-event.ab-event", ({ strapi }) => ({
  async create(ctx: any) {
    if (!counts.allow(countKey(ctx) || "?")) { ctx.status = 429; ctx.body = { error: "Too many requests" }; return; }

    const d = (ctx.request.body && ctx.request.body.data) || {};
    const data = {
      documentRef: String(d.documentRef || "").slice(0, 200),
      variant: d.variant === "B" ? "B" : "A",
      kind: d.kind === "conversion" ? "conversion" : "view",
    };
    if (!data.documentRef) { ctx.status = 400; ctx.body = { error: "documentRef required" }; return; }
    const created = await strapi.documents("api::ab-event.ab-event").create({ data });
    ctx.body = { data: created };
  },
}));
