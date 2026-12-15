# Strapi 5 CMS — build admin + compile, run in production. Debian slim so native
# deps (better-sqlite3 / sharp) build reliably; prod uses Postgres via DATABASE_*.
# Node 24: the e-mail provider (@strapi/provider-email-nodemailer 5.66) asks for 22 or later, and Strapi's package.json allows up to 24.
FROM node:24-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 build-essential && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
ENV NODE_ENV=production
RUN npm run build

FROM node:24-slim AS run
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=1337
# carry the fully-built app (dist/build/admin + native node_modules), owned
# by the base image's own non-root `node` user (uid 1000) instead of root —
# found running as root in a full-codebase audit (2026-09-12): the one
# Dockerfile in this repo with no USER stanza (webx-studio's own already
# has one, same pattern). Strapi's only writable path in production is
# public/uploads (the strapi-uploads volume mounted there in
# docker-compose.yml) — --chown here means that directory's ownership
# inside the image is `node`, which the volume then inherits on first
# creation (Docker copies a fresh named volume's mount point in from the
# image, ownership included).
COPY --from=build --chown=node:node /app ./
USER node
EXPOSE 1337
# Up is any answer below 500, not only a 2xx: while MFA_ENABLED is on (the default) admin-mfa.ts answers every path outside /api
# and /uploads, /_health included, with 401 until the sign-in at /api/mfa is done, so a check for a 2xx could never pass in a
# deployment. Strapi opens its port only after its start-up work, so an answer at all means it is up; no answer, or a 500, is what
# this check is for.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s \
  CMD node -e "fetch('http://localhost:1337/_health').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
CMD ["npm", "run", "start"]
