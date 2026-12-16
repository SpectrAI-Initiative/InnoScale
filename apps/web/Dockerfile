# syntax=docker.io/docker/dockerfile:1.7
# SPA shell (apps/web) + official OpenCode App static builds.
# Built from the repository root:
#   docker build -f apps/web/Dockerfile -t innoscale-web .
# Builder uses the shared Node base; runner is nginx only.
# Prefer DOCKER_BUILDKIT=1. The npm cache mount needs BuildKit; if a mirror
# rate-limits the syntax image, pin/pull docker.io/docker/dockerfile:1.7 first.
ARG BASE_IMAGE=innoscale-base:24.04-node24.22.3
ARG NGINX_IMAGE=nginx:stable-alpine

FROM ${BASE_IMAGE} AS builder

WORKDIR /app

COPY apps/web/package.json apps/web/package-lock.json ./apps/web/
RUN --mount=type=cache,target=/root/.npm \
    npm --prefix apps/web ci --no-audit --no-fund

COPY apps/web ./apps/web
COPY public/opencode-app ./public/opencode-app

ENV VITE_AGENT_RUNTIME=opencode
RUN npm --prefix apps/web run build \
    && mkdir -p /out/opencode-app \
    && if [ -d public/opencode-app ]; then cp -a public/opencode-app/. /out/opencode-app/; fi \
    && if [ -d apps/web/public/opencode-app ]; then cp -a apps/web/public/opencode-app/. /out/opencode-app/; fi \
    && cp -a apps/web/dist/. /out/spa/

FROM ${NGINX_IMAGE} AS runner

COPY deploy/nginx/web.spa.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /out/spa /usr/share/nginx/html
COPY --from=builder /out/opencode-app /usr/share/nginx/html/opencode-app

EXPOSE 80
