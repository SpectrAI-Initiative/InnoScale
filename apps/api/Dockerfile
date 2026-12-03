# Control plane image (apps/api). Built from the repository root so it can
# share src/lib with the Next app:
#   docker build -f apps/api/Dockerfile -t innoscale-api .
# Reuses the app base image (Ubuntu 24.04 + Node 24 + tini).
ARG BASE_IMAGE=innoscale-base:24.04-node24.22.3
# Same uid/gid as the app image (see the root Dockerfile).
ARG APP_UID=1000
ARG APP_GID=1000

# ── Stage 1: Build ────────────────────────────────────────────────
FROM ${BASE_IMAGE} AS builder

WORKDIR /app

COPY apps/api/package.json apps/api/package-lock.json ./apps/api/
RUN npm --prefix apps/api ci --no-audit --no-fund

COPY apps/api ./apps/api
COPY src ./src
COPY tsconfig.json ./

RUN npm --prefix apps/api run build

# ── Stage 2: Runtime ──────────────────────────────────────────────
FROM ${BASE_IMAGE} AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY apps/api/package.json apps/api/package-lock.json ./apps/api/
RUN npm --prefix apps/api ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --from=builder /app/apps/api/dist ./apps/api/dist

ARG APP_UID
ARG APP_GID

# Same uid as the app container so files match under the shared workspace mount.
RUN groupadd --system --gid "${APP_GID}" nodejs \
    && useradd --system --uid "${APP_UID}" --gid nodejs --home-dir /app --shell /usr/sbin/nologin nextjs

USER nextjs

EXPOSE 8787

ENTRYPOINT ["tini", "--"]
CMD ["node", "apps/api/dist/index.js"]
