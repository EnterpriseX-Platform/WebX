import { publicCmsUrl, publicControlUrl, publicPageViews, publicWordpressUrl } from "./lib/publicCmsRule.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Static export: the whole point of Phase 4 — content is fetched from
  // Strapi at BUILD time (see lib/cms.ts), the output is plain HTML/JS/CSS,
  // deployable to any static hosting or CDN.
  output: "export",
  // NEXT_DIST_DIR lets a production build run next to `next dev` (which keeps
  // .next/) without either breaking the other, e.g. NEXT_DIST_DIR=.next-build.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Static export can't run Next's image-optimization server.
  images: { unoptimized: true },
  // The browser never gets STRAPI_URL or WORDPRESS_URL (the build machine's
  // CMS addresses): client code calls PUBLIC_CMS_URL / PUBLIC_WORDPRESS_URL,
  // which are "" — calls switched off — when the build reads a CMS on
  // localhost but the site is published elsewhere (lib/publicCmsRule.mjs).
  // Server code reads STRAPI_URL / WORDPRESS_URL from the environment as
  // before (lib/cms.ts).
  env: {
    PUBLIC_CMS_URL: publicCmsUrl(process.env),
    PUBLIC_CONTROL_URL: publicControlUrl(process.env),
    PUBLIC_WORDPRESS_URL: publicWordpressUrl(process.env),
    // The page-view counter (docs/page-views.md): "on" only when the build says exactly PUBLIC_PAGE_VIEWS=on, and then it still needs
    // PUBLIC_CONTROL_URL. Anything else, and the default, is off: the pages send nothing.
    PUBLIC_PAGE_VIEWS: publicPageViews(process.env),
    // The default workspace is at "/" (lib/edition.ts): the pages and the browser's code must agree on which.
    WEBX_DEFAULT_TENANT: process.env.WEBX_DEFAULT_TENANT || "",
  },
};
export default nextConfig;
