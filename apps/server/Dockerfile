# syntax=docker/dockerfile:1
#
# One image for the whole app: the Elysia API server, which also serves the web
# client's static build. `--target web` builds the client alone behind Caddy, which
# proxies /api to a service named `api` (usagefleet.com runs the two apart).
# Build context is the MONOREPO ROOT, not this directory:
#   NPM_TOKEN=<read:packages token> docker build -f apps/server/Dockerfile --secret id=NPM_TOKEN,env=NPM_TOKEN .
# (docker-compose.dev.yml and .github/workflows/image.yml do this.)

# ---- deps: workspace install (incl dev) for the build ----
# Base images are pinned by digest: the published image is what self-hosted servers pull, so its
# base must not change between two builds of one commit. Dependabot (.github/dependabot.yml) moves the pins.
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS deps
WORKDIR /repo
# Manifests only, so a source-only change reuses this layer.
COPY package.json bun.lock .npmrc ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
COPY apps/cli/package.json apps/cli/
COPY packages/shared/package.json packages/shared/
# @rokartur/ui lives on GitHub Packages; the token is a BuildKit secret, written and removed in this one layer.
RUN --mount=type=secret,id=NPM_TOKEN \
  echo "//npm.pkg.github.com/:_authToken=$(cat /run/secrets/NPM_TOKEN)" > ~/.npmrc \
  && bun install --frozen-lockfile \
  && rm ~/.npmrc

# ---- dev: bind-mounted source, the API server plus Vite with HMR ----
FROM deps AS dev
WORKDIR /repo
ENV HOST=0.0.0.0
EXPOSE 3000
CMD ["sh", "-c", "bun install --frozen-lockfile && bun run db:migrate && exec bun run --parallel dev:server dev:web"]

# ---- builder: the web client's static build + the server and migrator bundled to plain JS ----
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS builder
WORKDIR /repo
COPY --from=deps /repo/node_modules ./node_modules
COPY . .
# No build-time env needed: bundling never runs the server modules, so the
# DATABASE_URL guard doesn't fire during the build.
RUN bun run --filter @usagefleet/web build && bun run --filter @usagefleet/server build

# ---- web: the client's static build alone; /api goes to the `api` service ----
FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS web
COPY apps/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=builder /repo/apps/web/dist /srv
EXPOSE 3000

# ---- runner: Bun, no node_modules (the bundles carry every dependency), non-root ----
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS runner
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WEB_DIST=/app/web

COPY --from=builder --chown=bun:bun /repo/apps/server/dist ./dist
COPY --from=builder --chown=bun:bun /repo/apps/web/dist ./web

# Migration assets (SQL + bundled migrator), kept at /app for the entrypoint.
COPY --from=builder --chown=bun:bun /repo/apps/server/drizzle ./drizzle
COPY --chown=bun:bun apps/server/docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["bun", "dist/index.js"]
