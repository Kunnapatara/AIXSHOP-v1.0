# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Install production-only dependencies from bun.lock
# ==============================================================================
FROM oven/bun:1-slim AS prod-deps
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ==============================================================================
# Stage 2: Install full dependencies and build Vite frontend SPA
# ==============================================================================
FROM oven/bun:1-slim AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src

RUN bun run build

# ==============================================================================
# Stage 3: Minimal Node.js 22 runtime image (shared by Cloud Run Service & Jobs)
# ==============================================================================
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
# Cloud Run sets PORT dynamically at runtime (default 8080); server.ts falls back to 3000 when unset.
EXPOSE 8080

# Production dependencies (includes tsx runtime launcher, express, pg, stripe, vite, etc.)
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules

# Compiled frontend SPA bundle served by Express in production
COPY --from=builder --chown=node:node /app/dist ./dist

# Server entrypoint, backend modules, PostgreSQL migrations (001-021), shared domain/data/types, and public assets
COPY --chown=node:node package.json tsconfig.json server.ts ./
COPY --chown=node:node public ./public
COPY --chown=node:node src/server ./src/server
COPY --chown=node:node src/domain ./src/domain
COPY --chown=node:node src/data ./src/data
COPY --chown=node:node src/types ./src/types

# Exclude test files from final production image
RUN find /app/src -type f -name '*.test.ts' -delete

USER node

# Launch Node directly with the tsx loader (same runtime as `npm start`: tsx server.ts) so PID 1 receives
# SIGTERM directly for graceful shutdown. Cloud Run Migration Jobs override with `npm run db:status` / `npm run db:migrate`.
CMD ["node", "--import", "tsx", "server.ts"]
