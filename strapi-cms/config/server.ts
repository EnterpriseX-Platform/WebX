import type { Core } from '@strapi/strapi';

const config = ({ env }: Core.Config.Shared.ConfigParams): Core.Config.Server => ({
  host: env('HOST', '0.0.0.0'),
  port: env.int('PORT', 1337),
  app: {
    keys: env.array('APP_KEYS'),
  },
  // Off by default (Koa/Strapi then use the raw socket address for
  // ctx.request.ip — correct for a docker-compose-only deploy with no
  // reverse proxy in front). Set TRUST_PROXY=true only when Strapi
  // genuinely sits behind a reverse proxy you control (DEPLOY.md's own
  // "HTTPS/TLS terminated in front" step) — this is what makes
  // ctx.request.ip trust X-Forwarded-For at all. middlewares/rate-limit.ts
  // and middlewares/traffic-log.ts both read ctx.request.ip, so both are
  // only as trusting of X-Forwarded-For as this flag says to be: with it
  // off, a client cannot choose the IP address the legally-mandated traffic
  // log records (พ.ร.บ.คอมพิวเตอร์ retention) by sending the header; with it
  // on, both see real per-client IPs behind the proxy.
  proxy: env.bool('TRUST_PROXY', false),
});

export default config;
