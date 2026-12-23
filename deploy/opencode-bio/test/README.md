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

## About This `test/` Directory (Legacy `bio12`–`bio14` Scripted-Relay Suite)

This directory preserves the offline scripted-relay behavioral regression suite originally built for `v2.4.3-bio12`–`v2.4.3-bio14`. Using a local mock OpenAI-compatible HTTP server (`relay.mjs`), it exercises real container startups, OpenCode server loops, and guard-rail plugins without calling an external LLM:

| File | What it tests |
|---|---|
| `relay.mjs` | Local scripted OpenAI-compatible mock relay helper used by `.mjs` suites |
| `agent.mjs` | End-to-end OpenCode server loop & tool execution |
| `budget.mjs`, `budget64.mjs` | `budget-guard` soft warnings, hard lock, and per-session episode resets |
| `config-tamper.mjs` | Root-owned `/etc/opencode` + `/run/innoscale-opencode/config` tamper resistance |
| `effort.mjs` | `INNOSCALE_RELAY_REASONING_EFFORT` request-body overlay behavior |
| `offer.mjs` | System prompt & offered tool list inspection |
| `search-mode.mjs` | Search mode switching and `search-note*.md` injection |
| `seq.mjs`, `seq-progress.mjs` | `seq-options` blind multi-option evaluation plugin |
| `verifier.mjs` | Blind `verifier` subagent and `sync-subagent` return path |
| `case-keys.mjs` | `bench-guard` path-normalization & answer-isolation defense |
| `image.sh`, `software.sh`, `tools.sh`, `seed.sh` | Shell-based image, CLI bio tools, and workspace seeding checks |
| `run-all.sh` | Runner script (Linux/macOS; uses `DOCKER="${DOCKER:-docker}"`) |

> **Compatibility note for `bio17+`**: Some scripts in this preserved suite (`image.sh`, `offer.mjs`, `case-keys.mjs`, `agent.mjs`, `search-mode.mjs`) still reference `bio14`-era expectations such as 4 legacy `case-01..04` directories or `tinyfish`-only search config, and `seed.sh`/`tools.sh` mount host directories via `-v` (Linux/macOS friendly). Use `verify-image.py` as the authoritative `bio17+` delivery gate, and adapt individual `.mjs` suites when regressing specific OpenCode plugin behaviors.
