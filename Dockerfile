# Multi-stage build for the Kubik web console (Vite SPA served by unprivileged nginx).
FROM oven/bun:1.5.0-alpine AS builder

RUN apk add --no-cache nodejs npm

WORKDIR /app

COPY package.json bun.lock ./
COPY packages/sdk/package.json ./packages/sdk/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/cli/package.json ./packages/cli/package.json

RUN bun install --frozen-lockfile

COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY packages/sdk ./packages/sdk
COPY convex/_generated ./convex/_generated
COPY public ./public
COPY src ./src

ARG VITE_CONVEX_URL=http://127.0.0.1:3210
ARG VITE_CONVEX_SITE_URL=http://127.0.0.1:3211
ARG VITE_SENTRY_DSN=
ARG VITE_SENTRY_ENVIRONMENT=self-hosted

ENV VITE_CONVEX_URL=${VITE_CONVEX_URL} \
    VITE_CONVEX_SITE_URL=${VITE_CONVEX_SITE_URL} \
    VITE_SENTRY_DSN=${VITE_SENTRY_DSN} \
    VITE_SENTRY_ENVIRONMENT=${VITE_SENTRY_ENVIRONMENT} \
    NODE_ENV=production

RUN bun run sdk:build && bun run build:vite

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

COPY --chown=101:101 docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder --chown=101:101 /app/dist /usr/share/nginx/html

USER 101
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1
