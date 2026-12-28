# The pre-commit hook bumps the version in package.json/package-lock.json on
# every commit, which would bust the npm ci layer cache every build. Install
# from copies with the version zeroed so that layer only rebuilds when
# dependencies actually change.
FROM node:24-slim AS manifest
WORKDIR /app
COPY package.json package-lock.json ./
RUN node -e "const fs = require('fs'); for (const f of ['package.json', 'package-lock.json']) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.version = '0.0.0'; if (j.packages && j.packages['']) j.packages[''].version = '0.0.0'; fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\\n'); }"

# Install dependencies only when needed
FROM node:24-slim AS deps
RUN apt-get update && apt-get install -y libc6-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=manifest /app/package.json /app/package-lock.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci

# Rebuild the source code only when needed
FROM node:24-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/lib/generated ./lib/generated
COPY . .
RUN npm run build

# Production image, copy all the files and run next
FROM node:24-slim AS runner
WORKDIR /app

# Debian fixes newer than the base image. CI passes the date so this layer is rebuilt daily
# instead of coming from the build cache. Only node runs here, and the package managers
# bundled with it bring vulnerable packages of their own (#338).
ARG OS_PATCH_DATE
RUN echo "OS packages as of ${OS_PATCH_DATE:-build}" \
    && apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

ARG VERSION
ENV APP_VERSION=$VERSION
ENV NODE_ENV production

# Node's default heap-sizing heuristic self-limits old-space to roughly half
# of detected memory rather than the fly.toml VM size -- confirmed via a
# prod OOM crash whose GC trace showed the heap plateauing at ~480-490MB and
# dying, on a machine with 1024MB available. Bumping the VM's memory alone
# doesn't help because Node never tries to use the extra room -- this cap
# must be bumped by hand every time fly.toml's [[vm]] memory changes.
# VM is now 2048MB (bumped from 1024MB after a second OOM crash during a
# large ridden-roads recompute); cap explicitly at 1536MB, leaving ~512MB
# headroom for non-heap overhead (native buffers, the OS, etc.).
ENV NODE_OPTIONS="--max-old-space-size=1536"

RUN groupadd --system --gid 1001 nodejs
RUN useradd --system --uid 1001 nextjs

COPY --from=builder /app/public ./public

# Set the correct permission for prerender cache
RUN mkdir .next
RUN chown nextjs:nodejs .next

# lib/osmDiskCache.ts writes to $OSM_CACHE_DIR (defaults to ./.cache/osm) as a
# local tier that avoids repeat DB egress within a machine's lifetime -- /app
# itself is root-owned, so without this the nextjs user's mkdir fails (EACCES)
# on every request and that tier silently never works.
RUN mkdir -p .cache && chown nextjs:nodejs .cache

# Automatically leverage output traces to reduce image size
# https://nextjs.org/docs/advanced-features/output-file-tracing
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# The worker container on Nastromo (scripts/worker-tick-loop.js) runs this same
# server.js plus a small self-ticking loop (scripts/worker-tick-loop.js) that
# calls its own internal-only endpoint (app/api/internal/ridden-roads-tick) --
# see lib/riddenRoadsRefresh.ts for why: a large ridden-roads recompute used
# to run inline in the web process and could OOM-crash or block it for 10+
# minutes. The tick-loop script is plain dependency-free JS, so it needs
# nothing beyond what's already in this image.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/worker-tick-loop.js ./scripts/worker-tick-loop.js

USER nextjs

EXPOSE 3888

ENV PORT 3888
# server.js binds to $HOSTNAME, which Docker sets to the container ID; without
# this the worker's tick loop can't reach its own server on localhost.
ENV HOSTNAME 0.0.0.0

CMD ["node", "server.js"]
