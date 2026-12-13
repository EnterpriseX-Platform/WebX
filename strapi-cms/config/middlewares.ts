import type { Core } from '@strapi/strapi';

const config = ({ env }: Core.Config.Shared.ConfigParams): Core.Config.Middlewares => [
  'strapi::logger',
  'strapi::errors',
  'strapi::security',
  {
    // CORS — public-site (the actual running Next.js public site, both its
    // dev server and its local static-export server) needs this for any
    // direct browser->Strapi call, e.g. CookieConsent.tsx posting to
    // /api/consent-logs. localhost:8080 predates public-site entirely: it
    // was for a separate static prototype of a site
    // that was never the running product — kept here since it's
    // harmless, not because anything still depends on it. A real deployment
    // adds its production public-site domain(s) via WEBX_PUBLIC_SITE_ORIGINS
    // (comma-separated) rather than another code change.
    name: 'strapi::cors',
    config: {
      origin: [
        'http://localhost:8080', 'http://127.0.0.1:8080',
        'http://localhost:3100', 'http://localhost:8095',
        ...env.array('WEBX_PUBLIC_SITE_ORIGINS', []),
      ],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    },
  },
  'strapi::poweredBy',
  'global::traffic-log',
  // C6: with WEBX_CONTROL_OWNS=1 the types webx-control holds now answer 410 here (src/middlewares/control-owns.ts)
  'global::control-owns',
  'global::admin-mfa',
  'global::seo',
  'strapi::query',
  'strapi::body',
  // Moved to run AFTER strapi::body (was before it) — the /admin/login
  // branch below now keys per-email, which needs ctx.request.body.email
  // parsed, and that isn't populated yet any earlier in the chain.
  'global::rate-limit',
  'global::tenant',
  'global::captcha-guard',
  'strapi::session',
  'strapi::favicon',
  'strapi::public',
];

export default config;
