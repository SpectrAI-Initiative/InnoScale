# syntax=docker.io/docker/dockerfile:1.7
# Control plane image (apps/api). Built from the repository root so it can
# compile shared modules under src/lib. Runtime also ships drizzle/ (startup
# migrations) and skills/ (default skill sync on GET /api/skills):
#   docker build -f apps/api/Dockerfile -t innoscale-api .
# Builder and runner both start from the shared base (Ubuntu 24.04 + Node 24 + tini).
ARG BASE_IMAGE=innoscale-base:24.04-node24.22.3
# Same uid/gid as the OpenCode sidecar (shared /research mount).
ARG APP_UID=999
ARG APP_GID=999

# ── Stage 1: Build ────────────────────────────────────────────────
FROM ${BASE_IMAGE} AS builder

WORKDIR /app

COPY apps/api/package.json apps/api/package-lock.json ./apps/api/
RUN --mount=type=cache,target=/root/.npm \
    npm --prefix apps/api ci --no-audit --no-fund

COPY apps/api ./apps/api
COPY src ./src
COPY tsconfig.json ./

RUN npm --prefix apps/api run build

# ── Stage 2: Runtime ──────────────────────────────────────────────
FROM ${BASE_IMAGE} AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY apps/api/package.json apps/api/package-lock.json ./apps/api/
RUN --mount=type=cache,target=/root/.npm \
    npm --prefix apps/api ci --omit=dev --no-audit --no-fund

COPY --from=builder /app/apps/api/dist ./apps/api/dist
# Drizzle migrations run at control-plane startup (no Next instrumentation).
COPY drizzle ./drizzle
# Built-in SKILL.md tree; ensureProjectDefaultSkills reads process.cwd()/skills.
COPY skills ./skills

# The docker sandbox provider shells out to the docker CLI and the host socket.
# LibreOffice Impress converts agent-generated .pptx artifacts to PDF for the
# browser preview panel; Noto CJK keeps Chinese slide text rendering correctly.
# NOTE: arm64 Ubuntu deb822 sources use ports.ubuntu.com/ubuntu-ports, which the
# base image's mirror rewrite does NOT cover (it only handles archive/security).
# Rewrite it here too, otherwise large packages (fonts-noto-cjk) stall on the
# official CDN. Retries added for transient mirror hiccups.
ARG APT_MIRROR=mirrors.aliyun.com
RUN set -eux; \
    sed -i \
      -e "s|http://ports.ubuntu.com/ubuntu-ports|http://${APT_MIRROR}/ubuntu-ports|g" \
      -e "s|https://ports.ubuntu.com/ubuntu-ports|http://${APT_MIRROR}/ubuntu-ports|g" \
      /etc/apt/sources.list.d/ubuntu.sources; \
    apt-get -o Acquire::Retries=5 update; \
    apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
        docker.io \
        libreoffice-impress \
        fonts-noto-cjk; \
    rm -rf /var/lib/apt/lists/*

ARG APP_UID
ARG APP_GID

# Same uid as the app container so files match under the shared workspace mount.
RUN groupadd --system --gid "${APP_GID}" nodejs \
    && useradd --system --uid "${APP_UID}" --gid nodejs --home-dir /app --shell /usr/sbin/nologin nextjs

USER nextjs

EXPOSE 8787

ENTRYPOINT ["tini", "--"]
CMD ["node", "apps/api/dist/index.js"]
