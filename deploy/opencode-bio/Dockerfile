# v2.4.3-bio18: the bio research image plus ADMET-AI installed locally.
#
# The previous bio image is built outside this repository, so this adds a layer
# on top of it instead of rebuilding it. Nothing already in the base image is
# upgraded: the packages present there are written to a constraint file first.
#
#   docker build -t ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio18 deploy/opencode-bio
#
# Sources are mirrors inside China: PyPI through TUNA, the CPU build of torch
# through Aliyun (the PyPI build of torch brings the CUDA runtime, several GB).
ARG BASE_IMAGE=ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
FROM ${BASE_IMAGE}

USER root
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG TORCH_WHEELS=https://mirrors.aliyun.com/pytorch-wheels/cpu/
ENV VENV=/opt/innoscale/bio-python/venv
ENV SITE_PACKAGES=$VENV/lib/python3.12/site-packages

COPY --chmod=0644 bio18-requirements.txt /tmp/bio18-requirements.txt
RUN set -eu; \
    "$VENV/bin/pip" freeze > /tmp/bio18-installed.txt; \
    "$VENV/bin/pip" install --no-cache-dir --index-url "$PIP_INDEX_URL" --find-links "$TORCH_WHEELS" \
      --constraint /tmp/bio18-installed.txt --requirement /tmp/bio18-requirements.txt; \
    "$VENV/bin/pip" check; \
    "$VENV/bin/python" -m compileall -q "$SITE_PACKAGES/admet_ai" "$SITE_PACKAGES/chemprop" "$SITE_PACKAGES/torch"; \
    rm -f /tmp/bio18-requirements.txt /tmp/bio18-installed.txt

# One command for ADMET predictions, on the PATH the sandbox already uses.
COPY --chmod=0755 innoscale-admet $VENV/bin/innoscale-admet

# The models ship inside the admet_ai wheel. The check runs as the user the
# sandbox runs as, because that is who has to be able to load them.
COPY --chmod=0755 check_admet.py /tmp/bio18-check-admet.py
RUN set -eu; su -s /bin/sh opencode -c '"$VENV/bin/python" /tmp/bio18-check-admet.py'; rm -f /tmp/bio18-check-admet.py

# The research method that the image carries tells the agent to read its task
# from ./solver-prompt.txt, which only evaluation runs write. In a conversation
# the user's message is the task.
COPY --chmod=0755 patch_harness.py /tmp/bio18-patch-harness.py
RUN set -eu; python3 /tmp/bio18-patch-harness.py /opt/innoscale/bio-harness/AGENTS.md; rm -f /tmp/bio18-patch-harness.py

# The bundled skills call an MCP client function that mcp 2.x renamed.
COPY --chmod=0644 innoscale_mcp_compat.py $SITE_PACKAGES/innoscale_mcp_compat.py
RUN set -eu; echo "import innoscale_mcp_compat" > "$SITE_PACKAGES/zz-innoscale-mcp-compat.pth"

# Only the skills this image changes are copied; the rest stay as the base image has them.
# Directories need the search bit, or the sandbox user cannot open the skills inside them.
COPY skills/ /opt/innoscale/skills/
COPY --chmod=0755 probe_scp.py /opt/innoscale/bin/probe_scp.py
COPY --chmod=0644 rewrite_skills.py /tmp/bio18-rewrite-skills.py
COPY --chmod=0644 update_skills.py /tmp/bio18-update-skills.py
COPY --chmod=0755 check_skills.sh /tmp/bio18-check-skills.sh
# Most skills here come from the base image, so they are sanitised in place
# rather than trusted to be clean: rewrite_skills.py moves every Hub call onto
# the platform proxy, and check_skills.sh fails the build if a credential
# survives anywhere under /opt/innoscale/skills.
RUN set -eu; \
    find /opt/innoscale/skills -type d -exec chmod 0755 {} +; \
    find /opt/innoscale/skills -type f -exec chmod 0644 {} +; \
    python3 /tmp/bio18-rewrite-skills.py /opt/innoscale/skills; \
    python3 /tmp/bio18-update-skills.py /opt/innoscale/skills; \
    rm -f /tmp/bio18-rewrite-skills.py /tmp/bio18-update-skills.py; \
    su -s /bin/sh opencode -c /tmp/bio18-check-skills.sh; \
    rm -f /tmp/bio18-check-skills.sh

LABEL ai.innoscale.opencode.bio-tag=v2.4.3-bio18 \
      ai.innoscale.opencode.bio-adds=admet_ai-2.0.1,torch-2.15.0+cpu
