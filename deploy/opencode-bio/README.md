# opencode-bio: the bio research sandbox image

`Dockerfile` here builds `innoscale-opencode-runtime:v2.4.3-bio18`: the previous bio image (`v2.4.3-bio17`) plus a local ADMET-AI install and updated skills. The bio17 build tree is not part of this repository, so this adds layers on top of that image instead of rebuilding it.

## What the image adds

- **ADMET-AI** (`admet_ai` 2.0.1 with its trained models), `chemprop`, the CPU build of `torch` 2.15.0 and their dependencies, in the same Python environment the image already uses (`/opt/innoscale/bio-python/venv`). `LD50_Zhu`, `QED` and about a hundred other ADMET properties can be computed without `pip install` or a remote service. `bio18-requirements.txt` pins every package added; packages already in the base image keep their versions.
- **`innoscale_mcp_compat.py`**: restores `mcp.client.streamable_http.streamablehttp_client`, the call the bundled skills were written against and that `mcp` 2.x renamed. It no longer touches credentials.
- **Skills** under `skills/`: `drugsda-admet` and `admet_druglikeness_report` now use ADMET-AI and RDKit.
- **`rewrite_skills.py`**: moves every skill's SCP Hub call onto the platform proxy. A skill used to carry the Hub credential in its own source, so the key sat in the image, in git and in every sandbox; it now calls `INNOSCALE_SCP_BASE_URL` with the Broker's short-lived `INNOSCALE_RELAY_API_KEY`. Most skills here come from the base image, so this runs over `/opt/innoscale/skills` at build time instead of trusting that copy to be clean.
- **`update_skills.py`**: marks the skills that need a Hub server which is not answering, naming the server. The Hub is not down as a whole -- 26 of its 35 servers answer -- so the notice is per server, not blanket.
- **`check_skills.sh`**: fails the build if a Hub host, a Hub key header or a Hub key is left anywhere under `/opt/innoscale/skills`.
- **`probe_scp.py`** (shipped to `/opt/innoscale/bin`): re-measures which Hub servers answer, through the proxy, so `UNAVAILABLE` in `update_skills.py` can be re-tuned without a credential.

## Build

Packages come from mirrors inside China: PyPI through TUNA, the CPU build of `torch` through Aliyun. The build loads the ADMET models and predicts a known molecule (`check_admet.py`); it fails if the prediction is off.

```powershell
docker build -t ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio18 deploy/opencode-bio
```

To build on another base image, pass `--build-arg BASE_IMAGE=<image>`.

## Use it

Local: set `SANDBOX_RUNTIME_IMAGE` to the bio18 image in `.env.docker.local` before `scripts/docker-up-local.ps1`; the script keeps the value.

Pre and production (provider `ags`): the sandbox runs the image named in the AGS tool template. Create a tool from the bio18 image, point `SANDBOX_AGS_TOOL_NAME` at it, and set `SANDBOX_RUNTIME_IMAGE` to the bio18 image as well. `SANDBOX_DEFAULT_AGENT=bioresearch` stays as it is.

## Still open

Nine Hub servers do not answer and no change on this side reaches them: `1/VenusFactory` (fails to connect), `3/DrugSDA-Model` (no response), and `2/DrugSDA-Tool`, `17/BioInfo-Tools`, `29/SciToolAgent-Bio`, `30/SciToolAgent-Mat`, `31/SciToolAgent-Chem`, `33/SeisOBS-Tool`, `36/ToolUniverse` (isolated upstream). `2/DrugSDA-Tool` alone is needed by 55 skills, which makes it the one worth raising with the platform first. The skills that need them carry a notice naming the server; a tool with no local equivalent cannot be used, and the answer should say so rather than retry.

`skills/` at the repository root is an older copy of the skill library and differs from the image for 132 files. The image keeps the base image's copies except for the two directories here.
