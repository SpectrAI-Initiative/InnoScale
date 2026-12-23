# Offline Behavioral Regression Suite (`deploy/opencode-bio/test/`)

## Primary `bio17+` Delivery Gate

For routine `v2.4.3-bio17` and later (`bio18+`) builds, run the cross-platform delivery gate first:

```bash
python3 deploy/opencode-bio/scripts/verify-image.py \
  ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 \
  --expected-tag v2.4.3-bio17
```

`verify-image.py` requires **zero host bind mounts** (works identically on Linux, macOS, and Windows Docker Desktop) and validates:
- Image labels & metadata (`bio-tag`, `harness`, `pin`, `version`)
- Pinned `/usr/local/bin/opencode` SHA256 (`7c057926...`)
- `/opt/innoscale` root-owned read-only permissions & `0700` on `bio-harness/tests`
- `/opt/innoscale/bio-cases` strict 10-case `T01..T10` `input/`-only check (zero answer leakage)
- Harness syntax (`bash -n`, `py_compile`, `node --check` on all 8 plugins, `jq` on `harness-config.json`)
- Zero hardcoded secrets/credentials inside `/opt/innoscale` and entrypoint
- `uid 1000` (`opencode`) runtime checks: venv imports, ADMET-AI inference (`innoscale-admet`), `bio_tools.py`, 229 skills readability, CJK fonts, bio + general CLI tools, and `docker` absence.

## Scripts That Pass Directly on `v2.4.3-bio17+`

Besides `verify-image.py` (the primary delivery gate), the following shell suites work directly on `v2.4.3-bio17+`:

- **`tools.sh`** (**26/26 real bio CLI computation checks**, zero bind mounts — works on Linux, macOS, and Windows via stdin):
  ```bash
  docker run --rm -i --user 1000:1000 --entrypoint /bin/sh \
    ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17 -s \
    < deploy/opencode-bio/test/tools.sh
  ```
- **`software.sh`** (verifies 28 bio CLI binaries, 19 core Python packages including `pydna` & `rdkit`, and sample runs as `uid 1000`, Linux/macOS/Git Bash):
  ```bash
  DOCKER=docker bash deploy/opencode-bio/test/software.sh \
    ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
  ```
- **`seed.sh`** (verifies fresh workspace seeding, restart idempotency, `INNOSCALE_BIO_SEED=off`, and read-only workspace handling; requires Linux/macOS host `-v` mount):
  ```bash
  DOCKER=docker bash deploy/opencode-bio/test/seed.sh \
    ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
  ```

## About This `test/` Directory (Preserved `bio12`–`bio14` Scripted-Relay Suite)

This directory preserves the offline scripted-relay behavioral regression suite originally built for `v2.4.3-bio12`–`v2.4.3-bio14`. Using a local mock OpenAI-compatible HTTP server (`relay.mjs`), it exercises real container startups, OpenCode server loops, and guard-rail plugins without calling an external LLM:

| File | `bio17+` Status | What it tests |
|---|---|---|
| `tools.sh` | **Pass (26/26)** | Real computation tests for BLAST, MAFFT/MUSCLE/ClustalO, HMMER, FastTree, 7 EMBOSS tools, seqtk, fastp, BWA, minimap2, samtools, bcftools, bedtools, bgzip+tabix, primer3 (runs zero-bind-mount via stdin) |
| `software.sh` | **Pass** | Verifies bio15+ CLI tools and 19 Python libraries in `/opt/innoscale/bio-python/venv` as `uid 1000` |
| `seed.sh` | **Pass (Linux/macOS)** | Workspace seeding (`bio_tools.py`, `deepseek_search_mcp.py`, `.skills`), restart idempotency, and read-only mount handling |
| `relay.mjs` | Helper | Local scripted OpenAI-compatible mock relay helper used by `.mjs` suites |
| `budget.mjs`, `budget64.mjs` | Legacy / adapt | `budget-guard` soft warnings, hard lock, and per-session episode resets |
| `config-tamper.mjs` | Legacy / adapt | Root-owned `/etc/opencode` + `/run/innoscale-opencode/config` tamper resistance |
| `effort.mjs` | Legacy / adapt | `INNOSCALE_RELAY_REASONING_EFFORT` request-body overlay behavior |
| `seq.mjs`, `seq-progress.mjs` | Legacy / adapt | `seq-options` blind multi-option evaluation plugin |
| `verifier.mjs` | Legacy / adapt | Blind `verifier` subagent and `sync-subagent` return path |
| `image.sh` | Legacy `bio14` | Expects 4 legacy `case-01..04` dirs (superseded by `verify-image.py` for 10 `T01..T10` cases) |
| `agent.mjs`, `offer.mjs`, `search-mode.mjs`, `case-keys.mjs` | Legacy `bio14` | Reference `bio14`-era expectations (4 `case-01..04` dirs or `tinyfish`-only search config) |
| `run-all.sh` | Runner (cwd-independent) | Runs the full suite from any working directory (`DOCKER="${DOCKER:-docker}" bash deploy/opencode-bio/test/run-all.sh <image>`); note legacy `bio14` suites above require adaptation before expecting 100% pass on `bio17+` |

> **Recommendation**: Always use `scripts/verify-image.py` + `test/tools.sh` (via stdin) as the authoritative `bio17+` delivery gate. Adapt individual `.mjs` suites when regressing specific OpenCode plugin behaviors on Linux/macOS.
