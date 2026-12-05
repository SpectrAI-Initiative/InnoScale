# App image. Reuses a prebuilt deps image (base + node_modules) so builds skip npm ci:
#   .\scripts\docker-build-deps.ps1   /  ./scripts/docker-build-deps.sh
#   (that script builds base first if missing)
# Override with DEPS_IMAGE=... / BASE_IMAGE=...
ARG DEPS_IMAGE=innoscale-deps:24.04-node24.22.3
ARG BASE_IMAGE=innoscale-base:24.04-node24.22.3
# uid/gid of the runtime user. The control plane and the OpenCode sidecar are
# built with the same values so files match under the shared /research mount.
# 999 is the id `useradd --system` allocated on this base image before the ids
# were pinned, so existing volumes and workspace files keep their owner.
# 1000 belongs to the base image's `ubuntu` user.
ARG APP_UID=999
ARG APP_GID=999

# ── Stage 1: Prebuilt dependencies (no npm ci here) ────────────────
FROM ${DEPS_IMAGE} AS deps

# ── Stage 2: Build the application ────────────────────────────────
FROM ${BASE_IMAGE} AS builder

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY next.config.ts tsconfig.json tsconfig.admin-cli.json ./
COPY postcss.config.mjs components.json drizzle.config.ts ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY config ./config
COPY plugins ./plugins

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

RUN npm run build
RUN npm run build:admin-cli

# ── Stage 3: Production runner ────────────────────────────────────
FROM ${BASE_IMAGE} AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

ARG APP_UID
ARG APP_GID

RUN groupadd --system --gid "${APP_GID}" nodejs && \
    useradd --system --uid "${APP_UID}" --gid nodejs --home-dir /app --shell /usr/sbin/nologin nextjs

# Copy standalone server output (includes traced node_modules with mysql2)
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/.admin-cli ./admin-cli

# Copy Drizzle migrations + config so the entrypoint can auto-migrate
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/drizzle.config.ts ./drizzle.config.ts

# Copy pre-built drizzle-kit and its deps from the deps stage (native modules already compiled)
COPY --from=deps /app/node_modules/drizzle-kit ./node_modules/drizzle-kit
# drizzle-orm and mysql2 are already in node_modules from standalone trace;
# ensure they exist (standalone may place them in nested paths)
COPY --from=deps /app/node_modules/drizzle-orm ./node_modules/drizzle-orm
COPY --from=deps /app/node_modules/mysql2 ./node_modules/mysql2
# pdf-parse depends on @napi-rs/canvas at runtime for DOM geometry polyfills.
# Copy the full namespace so the platform-specific binary package from the Linux
# build stage is available in the production runner.
COPY --from=deps /app/node_modules/@napi-rs ./node_modules/@napi-rs
# PDF.js resolves its worker dynamically outside Next.js tracing.
COPY --from=deps /app/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs ./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs

# Scholar PPT runs as a separate Node process, outside Next's file trace.
RUN --mount=from=deps,source=/app/node_modules,target=/tmp/deps \
    for package in pptxgenjs image-size queue jszip pako lie immediate setimmediate core-util-is inherits process-nextick-args util-deprecate; do \
      cp -a "/tmp/deps/$package" ./node_modules/ || exit 1; \
    done \
    && node --input-type=module -e 'import PptxGenJS from "pptxgenjs"; const deck = new PptxGenJS(); deck.addSlide(); await deck.write({ outputType: "nodebuffer" });'

# Native research skills. Next file tracing excludes this directory, and
# ensureProjectDefaultSkills reads it from the process working directory.
COPY skills ./skills

# Copy entrypoint
COPY scripts/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Prepare data directory
RUN mkdir -p /app/data && chown -R nextjs:nodejs /app/data

USER nextjs

EXPOSE 3000

ENTRYPOINT ["tini", "--"]
CMD ["/docker-entrypoint.sh"]
