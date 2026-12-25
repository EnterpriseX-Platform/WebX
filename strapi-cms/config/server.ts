import type { Core } from '@strapi/strapi';

const config = ({ env }: Core.Config.Shared.ConfigParams): Core.Config.Server => ({
  host: env('HOST', '0.0.0.0'),
  port: env.int('PORT', 1337),
  app: {
    keys: env.array('APP_KEYS'),
  },
  // No `proxy` option here. The address of a client (what the engine's own
  // per-address limits count, middlewares/rate-limit.ts and the public routes'
  // own counts, and what the legally-mandated traffic log records,
  // พ.ร.บ.คอมพิวเตอร์ retention) is worked out by utils/client-address.ts
  // from TRUST_PROXY: the address the connection came from, unless a reverse
  // proxy you control stands in front (DEPLOY.md's "HTTPS/TLS terminated in
  // front" step) and TRUST_PROXY says so; then it is the entry that proxy
  // added to X-Forwarded-For, never one to its left, which the caller writes.
  // Strapi's own option for this (server.proxy.koa) stays off: by default
  // it takes the first entry, and it also makes the engine believe
  // X-Forwarded-Host and X-Forwarded-Proto. So Strapi's own limiters (its
  // panel's /admin/login and the users-permissions sign-in routes) count the
  // address the connection came from, whatever TRUST_PROXY says.
});

export default config;
