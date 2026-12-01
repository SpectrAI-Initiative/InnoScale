# OpenCode runtime image for the InnoScale bridge.
# A thin wrapper around one pinned upstream release:
#   - runs as the app uid so files match under the shared workspace mount
#   - gives that user a writable HOME for SQLite and config
# Override OPENCODE_IMAGE to use a mirror or a different pin.
ARG OPENCODE_IMAGE=ghcr.io/anomalyco/opencode:2.1.4
FROM ${OPENCODE_IMAGE}

ENV HOME=/var/lib/opencode

RUN mkdir -p /var/lib/opencode \
    && chown -R 1001:1001 /var/lib/opencode

USER 1001:1001
