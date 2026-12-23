# opencode-bio: the bio research sandbox image

`Dockerfile` here builds `innoscale-opencode-runtime:v2.4.3-bio16`: the previous bio image (`v2.4.3-bio15`) plus a local ADMET-AI install and updated skills. The bio15 build tree is not part of this repository, so this adds layers on top of that image instead of rebuilding it.

## What the image adds

- **ADMET-AI** (`admet_ai` 2.0.1 with its trained models), `chemprop`, the CPU build of `torch` 2.15.0 and their dependencies, in the same Python environment the image already uses (`/opt/innoscale/bio-python/venv`). `LD50_Zhu`, `QED` and about a hundred other ADMET properties can be computed without `pip install` or a remote service. `bio16-requirements.txt` pins every package added; packages already in the base image keep their versions.
- **`innoscale_mcp_compat.py`**: restores `mcp.client.streamable_http.streamablehttp_client`, the call the bundled skills were written against and that `mcp` 2.x renamed.
- **Skills** under `skills/`: `drugsda-admet` and `admet_druglikeness_report` now use ADMET-AI and RDKit.
- **`update_skills.py`**: removes the skills whose SCP servers are all unavailable, and marks the
  ones that are only partly available so the agent knows which of their endpoints will not answer.
  No skill names the Hub or carries its key any more: they reach it through the control plane's
  `/scp/v1` proxy, with the Relay credential their sandbox was already given.

## Build

Packages come from mirrors inside China: PyPI through TUNA, the CPU build of `torch` through Aliyun. The build loads the ADMET models and predicts a known molecule (`check_admet.py`); it fails if the prediction is off.

```powershell
docker build -t ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio16 deploy/opencode-bio
```

To build on another base image, pass `--build-arg BASE_IMAGE=<image>`.

## Use it

Local: set `SANDBOX_RUNTIME_IMAGE` to the bio16 image in `.env.docker.local` before `scripts/docker-up-local.ps1`; the script keeps the value.

Pre and production (provider `ags`): the sandbox runs the image named in the AGS tool template. Create a tool from the bio16 image, point `SANDBOX_AGS_TOOL_NAME` at it, and set `SANDBOX_RUNTIME_IMAGE` to the bio16 image as well. `SANDBOX_DEFAULT_AGENT=bioresearch` stays as it is.

## Still open

The API key hard-coded in the 196 SCP Hub skills is rejected by the hub for every server tested. With a valid key supplied as `SCP_HUB_API_KEY`, the sample code in those skills runs again through the compatibility module. Without one, a skill that depends on a remote tool has to be replaced by local libraries.

`skills/` at the repository root is an older copy of the skill library and differs from the image for 132 files. The image keeps the base image's copies except for the two directories here.
