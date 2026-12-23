# bio16-overlay: ADMET-AI & SCP Hub Skill Overlay

> **Note**: This directory preserves the `v2.4.3-bio16` ADMET-AI overlay consumed by [`../Dockerfile.bio17`](../Dockerfile.bio17) and `scripts/build-bio-image.py`. For the current `v2.4.3-bio17` and `bio18+` packaging pipeline, see [`../README.md`](../README.md).

`Dockerfile` here builds the standalone `innoscale-opencode-runtime:v2.4.3-bio16` image on top of `v2.4.3-bio15` (archived reference; note that `../Dockerfile.bio17` splits `torch/lib` across two stages so every compressed OCI layer stays `< 150 MiB` for Tencent Cloud CCR).

## What the overlay adds

- **ADMET-AI** (`admet_ai` 2.0.1 with its trained models), `chemprop`, the CPU build of `torch` 2.15.0 and their dependencies, in the same Python environment the image already uses (`/opt/innoscale/bio-python/venv`). `LD50_Zhu`, `QED` and about a hundred other ADMET properties can be computed without `pip install` or a remote service. `bio16-requirements.txt` pins every package added; packages already in the base image keep their versions.
- **`innoscale_mcp_compat.py`**: restores `mcp.client.streamable_http.streamablehttp_client`, the call the bundled skills were written against and that `mcp` 2.x renamed.
- **Skills** under `skills/`: `drugsda-admet` and `admet_druglikeness_report` now use ADMET-AI and RDKit.
- **`update_skills.py`**: adds a notice to every other skill that calls the SCP Hub (`scp.intern-ai.org.cn`), because the hub rejects the API key those skills carry.

## Standalone bio16 Reference Build

Packages come from mirrors inside China: PyPI through TUNA, the CPU build of `torch` through Aliyun. The build loads the ADMET models and predicts a known molecule (`check_admet.py`); it fails if the prediction is off.

```bash
docker build -t innoscale-opencode-runtime:v2.4.3-bio16 deploy/opencode-bio/bio16-overlay
```

To build on another base image, pass `--build-arg BASE_IMAGE=<image>`. For `v2.4.3-bio17` (recommended), run `python3 deploy/opencode-bio/scripts/build-bio-image.py --mode bio17` instead.

## Still open

The API key hard-coded in the 194 SCP Hub skills is rejected by the hub for every server tested. With a valid key supplied as `SCP_HUB_API_KEY`, the sample code in those skills runs again through the compatibility module. Without one, a skill that depends on a remote tool has to be replaced by local libraries.

On `feature/bio-image-build`, `skills/` at the repository root is fully synchronized with `v2.4.3-bio15` (348/348 files, 229 skills), and applying this overlay (`skills/` + `update_skills.py`) reproduces `v2.4.3-bio17`'s `/opt/innoscale/skills/` byte-for-byte.
