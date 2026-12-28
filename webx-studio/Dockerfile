# WebX Studio (Next.js BFF) — multi-stage, standalone output.
# Node 22: the version Studio's CI jobs run; Node 20 reached the end of its support on 30 Apr 2026.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# next.config.mjs puts STRAPI_URL into the build (Next.js `env`), so the address the server and the browser code use is the one
# set here, and a STRAPI_URL set when the container starts changes nothing. The default is the Compose file's strapi service;
# build with --build-arg STRAPI_URL=<address> for another.
ARG STRAPI_URL=http://strapi:1337
ENV STRAPI_URL=$STRAPI_URL
# The public site's address, built into the browser code (NEXT_PUBLIC_): the page builder's canvas frames that site's
# preview page. Empty: http://localhost:3100, a public site running next to Studio on the same machine.
ARG NEXT_PUBLIC_PUBLIC_SITE_URL=
ENV NEXT_PUBLIC_PUBLIC_SITE_URL=$NEXT_PUBLIC_PUBLIC_SITE_URL
RUN npm run build

FROM node:22-alpine AS run
WORKDIR /app
# HOSTNAME: the standalone server listens on the address that HOSTNAME names, and Docker sets HOSTNAME to the container's
# id, which is the container's own network address and not the loopback address that the HEALTHCHECK below asks. 0.0.0.0 is
# every address.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# the standalone server needs node only: npm (and the packages bundled with it) leaves the image, Alpine takes its security updates
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && addgroup -g 1001 -S nodejs && adduser -S nextjs -u 1001
# standalone server + static assets only (no node_modules, no source)
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
USER nextjs
EXPOSE 3000
# 127.0.0.1 and not localhost: BusyBox's wget turns localhost into ::1, is refused there (the server listens on IPv4 only) and
# does not try 127.0.0.1 after it, so a check on localhost fails however well the server runs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1
CMD ["node", "server.js"]
