# innoscale-opencode-runtime:<pinId>: the official OpenCode server, built from the vendored tree.
#
# Build it with `node resource/opencode/tools/pin.mjs build-image`. The build context is the staging
# tree that `pin.mjs apply` prepares: the pristine upstream, InnoScale overlays and the pin's patches.
# The stages follow upstream's own release workflow (.github/workflows/release.yml): install with the
# pinned Bun, then `bun run build` in packages/cli, which also builds the official App and embeds it in
# the executable. The default target matches upstream's own Dockerfile. Needs Docker Engine 24+ (BuildKit).
#
# The same file builds online or offline (requirement F2). Online, the first stage installs the build
# tools and the dependencies from the network. Offline, `pin.mjs prefetch` has saved three images from an
# online build and `build-image --offline` passes them as BUN_IMAGE, RUNTIME_IMAGE and ENVD_IMAGE: the
# builder image already has the tools and the installed dependencies, so its apt step and the install
# step are skipped (their ARGs are then empty); the runtime stage starts from the saved runtime base, so
# the apt stage is not built at all; and Bun takes the executable it compiles with from the builder image
# (BUN_CACHE_DIR), not from the cache mount. The build runs with `--network=none` to prove it needs
# nothing else.
#
# Image mirrors default to ones reachable from mainland China. The apt mirror must serve plain HTTP,
# since the base image has no CA store yet; mirrors.aliyun.com (Dockerfile.base's default) timed out
# from a Docker Desktop host there, and mirrors.cloud.tencent.com redirects to HTTPS. Both are ARGs.
ARG BUN_IMAGE=docker.1ms.run/oven/bun:1.4.4-debian
ARG BASE_IMAGE=docker.1ms.run/library/ubuntu:24.04
# What the runtime stage starts from: the runtime-base stage below, or offline the bundle's image of it.
ARG RUNTIME_IMAGE=runtime-base
# Where the runtime stage copies envd from (see the stage): Tencent's own image of it, by digest.
ARG ENVD_IMAGE=ccr.ccs.tencentyun.com/ags-image/envd@sha256:339efc1a2186ae32b9cbe388c0069c33f9c844361d7dcbc830f4e9863d6e8e51
ARG ENVD_VERSION=v0.5.14

# ── Stage 0: Agent Sandbox's daemon ──────────────────────────────────────────────
# 腾讯云 AGS (Agent Sandbox) manages a custom image through its own daemon, envd: the image has to
# contain /usr/bin/envd and it has to run, or AGS's health check (GET /health on port 49983) fails and
# the sandbox never becomes ready. The binary is Tencent's own, copied out of the image its
# documentation names. BuildKit does not expand a variable in `COPY --from`, so that image is a stage
# of its own, named by the ENVD_IMAGE argument above; offline, the bundle's image of it
# (innoscale-opencode-envd:<pinId>) stands in. Nothing is run here, and no stage but the runtime one
# depends on it.
FROM ${ENVD_IMAGE} AS envd

# ── Stage 1: upstream dependencies ───────────────────────────────────────────────
FROM ${BUN_IMAGE} AS deps
# git: a dependency is fetched from GitHub by commit; unzip: build.ts unpacks the pinned Bun runtime;
# python3, make, g++: node-gyp based install scripts. Upstream's CI installs setuptools for the same reason.
ARG DEPS_APT_PACKAGES="ca-certificates curl git unzip python3 make g++"
RUN if [ -n "$DEPS_APT_PACKAGES" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends $DEPS_APT_PACKAGES \
      && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /src
# Offline this refreshes the source over the builder image's copy; node_modules is not in the context
# (.dockerignore) and stays as the builder image has it.
COPY . .
# Upstream's `prepare` script (husky) expects a git checkout; the staging tree is plain files.
ENV HUSKY=0
# Bun fetches dozens of packages at once by default. Through the NAT of Docker Desktop for Windows
# that many parallel downloads stall without ever timing out (four or more large files at once: at
# most one of six finished; three finished every time), so keep the number low. It costs no
# throughput there; raise it on a network that does not need it.
ARG BUN_HTTP_CONCURRENCY=3
ENV BUN_CONFIG_MAX_HTTP_REQUESTS=${BUN_HTTP_CONCURRENCY}
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
# The registry goes into bunfig.toml so it also covers the install that build.ts runs in packages/cli.
RUN sed -i "s|^\[install\]$|[install]\nregistry = \"${NPM_REGISTRY}\"|" bunfig.toml \
  && grep -q "^registry = " bunfig.toml
# The desktop workspace pulls Electron for every platform during the CLI build; this mirror serves it from China.
ENV ELECTRON_MIRROR=${ELECTRON_MIRROR}
# "install" online; "skip" offline, where the builder image already has node_modules. Bun's download
# cache lives in a BuildKit cache mount, so a rebuild of this stage relinks instead of downloading
# several gigabytes again.
ARG BUN_INSTALL_STEP=install
RUN --mount=type=cache,target=/root/.bun/install/cache \
    if [ "$BUN_INSTALL_STEP" = "install" ]; then bun install --frozen-lockfile --registry=${NPM_REGISTRY}; fi

# ── Stage 2: the official App, for the InnoScale front end ─────────────────────
# Two builds of the same App, both served under /opencode-app/<pinId>/ and both talking to the Agent
# Gateway at /api/opencode. This needs the pin's patch that lets a build name its server URL; without
# it the App would call the API under its own static prefix.
# - the standalone App at dist/, for the same-origin iframe;
# - the same App as a library at dist/embed/ (entry embed/opencode-app.js, stylesheet
#   embed/opencode-app.css), for a front end that mounts it into a page of its own. Its source is the
#   InnoScale overlay packages/app/innoscale/mount.tsx and its config vite.innoscale.config.ts.
FROM deps AS app
ARG PIN
ARG OPENCODE_VERSION
ARG APP_SERVER_URL=/api/opencode
RUN test -n "$PIN" && test -n "$OPENCODE_VERSION" \
  || { echo "build-image: PIN and OPENCODE_VERSION are required"; exit 1; }
ENV OPENCODE_CHANNEL=latest \
  VITE_OPENCODE_VERSION=${OPENCODE_VERSION} \
  VITE_OPENCODE_SERVER_MODE=origin \
  VITE_OPENCODE_SERVER_URL=${APP_SERVER_URL} \
  VITE_INNOSCALE_PIN=${PIN}
RUN cd packages/app \
  && bun run build --base=/opencode-app/${PIN}/ --emptyOutDir \
  && bun x vite build --config vite.innoscale.config.ts --base=/opencode-app/${PIN}/embed/

# Only the App's files, so `--target app-export --output type=local` exports them and nothing else.
FROM scratch AS app-export
COPY --from=app /src/packages/app/dist /

# ── Stage 3: the CLI, with the official App embedded ────────────────────────────
# "latest" is upstream's published release channel.
#
# build.ts first installs the optional native packages of every platform (several GB, Electron for
# every OS included). CLI_BUILD_SKIP_INSTALL=true leaves that out and relies on this builder's own
# platform packages, which is enough for a single target built on a matching host. It is faster but
# has not been exercised as much as the default; offline, it is exact, because the builder image was
# saved after that install had run.
#
# This stage is also the base of the offline bundle's builder image (`pin.mjs prefetch` saves the
# offline-builder stage built on it as innoscale-opencode-builder:<pinId>): the build tools and the whole
# installed dependency tree, so that the stages above it can run again with no network at all.
FROM deps AS cli
ARG OPENCODE_TARGET=linux-x64-baseline
ARG OPENCODE_VERSION
ARG CLI_BUILD_SKIP_INSTALL=false
# Where Bun keeps what it downloads to compile for another target than its own. To build the baseline
# x64 Linux executable on a Bun that is not itself the baseline build, Bun fetches that build of its
# own version (`bun-linux-x64-baseline-v<version>`) into its install cache and reuses it from there.
# Online that is the BuildKit cache mount below, which is part of no image and is reclaimed when
# BuildKit needs the space; offline it is a directory of the bundle's builder image (the
# offline-builder stage), which nothing reclaims.
ARG BUN_CACHE_DIR=/root/.bun/install/cache
RUN test -n "$OPENCODE_VERSION" || { echo "build-image: OPENCODE_VERSION is required"; exit 1; }
ENV OPENCODE_CHANNEL=latest
# The pin's patches come with tests of what they hold, and a build is where the patched sources and
# every dependency are at hand: they run here, so a patch that stops holding fails the build. Each is a
# directory of `packages/` and a test file in it, joined by a colon, separated by spaces; empty when a
# pin has none. The rest of upstream's suite is not run: it takes minutes and says nothing about the
# patches.
ARG PIN_SERVER_TESTS="server:test/perimeter.test.ts server:test/auth.test.ts core:test/session-stats.test.ts"
RUN set -e; for suite in $PIN_SERVER_TESTS; do cd "/src/packages/${suite%%:*}" && bun test "${suite#*:}"; done
RUN --mount=type=cache,target=/root/.bun/install/cache \
    export BUN_INSTALL_CACHE_DIR="$BUN_CACHE_DIR" \
    && cd packages/cli \
    && if [ "$CLI_BUILD_SKIP_INSTALL" = "true" ]; then bun run build --skip-install; else bun run build; fi \
    && rm -rf dist/.bun \
    && test -x "dist/cli-${OPENCODE_TARGET}/bin/opencode"

# ── Stage 3b: the builder of the offline bundle ────────────────────────────────
# `pin.mjs prefetch` saves this stage, not the one above, as the bundle's builder: the same, and with
# Bun's executable for the target inside the image. Without it an offline build has nowhere to take
# that executable from: it was never in any layer, only in the cache mount, so the build depended on
# what this one machine happened to have kept. When the mount holds nothing to copy, because the step
# above came from the build cache, the executable is had the way Bun gets it, which takes the network:
# this stage is built where there is one, never offline.
FROM cli AS offline-builder
ARG OPENCODE_TARGET=linux-x64-baseline
RUN --mount=type=cache,target=/root/.bun/install/cache \
    runtime="bun-${OPENCODE_TARGET}-v$(bun --version)" \
    && mkdir -p /opt/innoscale/bun-cache \
    && if [ ! -f "/root/.bun/install/cache/${runtime}" ]; then \
         mkdir -p /tmp/warm && cd /tmp/warm && echo 'console.log(1)' > warm.js \
         && bun build warm.js --compile --target="bun-${OPENCODE_TARGET}" --outfile warm > /dev/null; \
       fi \
    && cp "/root/.bun/install/cache/${runtime}" /opt/innoscale/bun-cache/ \
    && rm -rf /tmp/warm \
    && test -x "/opt/innoscale/bun-cache/${runtime}"

# ── Stage 4a: the runtime base ──────────────────────────────────────────────────
# Ubuntu with the runtime's packages. `pin.mjs prefetch` saves it as
# innoscale-opencode-runtime-base:<pinId>. An offline build starts the runtime stage from that image
# directly (RUNTIME_IMAGE), so this stage is not built at all there.
FROM ${BASE_IMAGE} AS runtime-base
ARG APT_MIRROR=mirrors.ustc.edu.cn
ARG RUNTIME_APT_PACKAGES="ca-certificates curl git jq ripgrep tini unzip python3"
# The base image has no CA store yet, so stay on plain HTTP. Ubuntu 24.04 uses deb822 sources.
RUN if [ -n "$RUNTIME_APT_PACKAGES" ]; then \
      sed -i \
        -e "s|http://archive.ubuntu.com/ubuntu|http://${APT_MIRROR}/ubuntu|g" \
        -e "s|http://security.ubuntu.com/ubuntu|http://${APT_MIRROR}/ubuntu|g" \
        -e "s|https://archive.ubuntu.com/ubuntu|http://${APT_MIRROR}/ubuntu|g" \
        -e "s|https://security.ubuntu.com/ubuntu|http://${APT_MIRROR}/ubuntu|g" \
        /etc/apt/sources.list.d/ubuntu.sources \
      && apt-get update \
      && apt-get install -y --no-install-recommends $RUNTIME_APT_PACKAGES \
      && rm -rf /var/lib/apt/lists/*; \
    fi

# ── Stage 4b: runtime ───────────────────────────────────────────────────────────
# From the stage above, or offline from the bundle's image of it (RUNTIME_IMAGE, declared at the top).
# (The image id still differs between an online and an offline build: a layer records the moment of its
# build, so only a step answered from the cache gives the same layer twice. pin.mjs holds the
# executable's hash against the online build's instead.)
FROM ${RUNTIME_IMAGE} AS runtime
ARG OPENCODE_TARGET=linux-x64-baseline
ARG PIN
ARG OPENCODE_VERSION
ARG UPSTREAM_COMMIT
ARG PATCHES_SERIES
ARG ENVD_VERSION
# The binary comes first on purpose: it makes this stage wait for the CLI build, so apt does not
# download at the same time as Bun. Root-owned and world-readable, so the user below can run it.
COPY --from=cli /src/packages/cli/dist/cli-${OPENCODE_TARGET}/bin/opencode /usr/local/bin/opencode

# The daemon of the envd stage above. Root-owned and world-readable like the server's. The entrypoint
# starts it on request only (INNOSCALE_ENVD=on) and, as root, as it has to be: until the platform has
# initialised it with its access token, whoever reaches its port can run commands and read this user's
# files, so a sandbox on any other host wants nothing listening there.
COPY --from=envd /usr/bin/envd /usr/bin/envd

# The server runs as a fixed unprivileged user, so the Broker's mounted volumes must be writable by
# uid 1000. ubuntu:24.04 already ships that id as "ubuntu", complete with groups such as sudo: the
# account is renamed and stripped of them, not duplicated. A base image without it gets the account.
# The pin and the version are what the image is named and labelled by, as in the App's stage above.
RUN test -n "$PIN" && test -n "$OPENCODE_VERSION" \
  && old_home="$(getent passwd 1000 | cut -d: -f6)" \
  && if [ -n "$old_home" ]; then \
       groupmod --new-name opencode "$(getent group 1000 | cut -d: -f1)" \
       && usermod --login opencode --home /home/opencode --shell /usr/sbin/nologin --groups "" --comment "OpenCode runtime" "$(getent passwd 1000 | cut -d: -f1)"; \
     else \
       groupadd --gid 1000 opencode \
       && useradd --uid 1000 --gid opencode --home-dir /home/opencode --no-create-home --shell /usr/sbin/nologin --comment "OpenCode runtime" opencode; \
     fi \
  && rm -rf "$old_home" \
  && mkdir -p /home/opencode /workspace /data/opencode \
  && chown -R opencode:opencode /home/opencode /workspace /data/opencode

COPY --chmod=0755 innoscale-image/entrypoint.sh /usr/local/bin/innoscale-opencode-entrypoint
COPY --chmod=0755 innoscale-image/healthcheck.sh /usr/local/bin/innoscale-opencode-healthcheck

ENV INNOSCALE_PIN=${PIN} \
  INNOSCALE_WORKSPACE_DIR=/workspace \
  INNOSCALE_DATA_DIR=/data/opencode \
  OPENCODE_VERSION=${OPENCODE_VERSION} \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
LABEL org.opencontainers.image.title="innoscale-opencode-runtime" \
  ai.innoscale.opencode.pin="${PIN}" \
  ai.innoscale.opencode.version="${OPENCODE_VERSION}" \
  ai.innoscale.opencode.upstream-commit="${UPSTREAM_COMMIT}" \
  ai.innoscale.opencode.patches-series="${PATCHES_SERIES}" \
  ai.innoscale.opencode.target="${OPENCODE_TARGET}" \
  ai.innoscale.opencode.envd-version="${ENVD_VERSION}"

# The image starts as root, and the server never does: the entrypoint starts itself again as the user
# above the moment it runs, and that process becomes the server. Root at the start is for two things.
# One is Agent Sandbox's daemon (see the envd stage): it can only start commands as root. The other is
# a volume the host has just mounted over the workspace or the data directory, empty and of root's: the
# entrypoint gives such a directory to the user above before it drops root, so that the volume works as
# it is mounted. A host that wants nothing of the container as root starts it with another user,
# `--user 1000:1000`; the entrypoint then refuses such a directory, saying why.
USER root
# The server is started in the workspace by the entrypoint itself, whatever directory the host starts
# the container in; this is where a shell into the container begins.
WORKDIR /workspace
EXPOSE 4096
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/innoscale-opencode-healthcheck"]
ENTRYPOINT ["tini", "--", "/usr/local/bin/innoscale-opencode-entrypoint"]
