import json
from pathlib import Path


config = json.loads(Path("opencode.json").read_text(encoding="utf-8"))
server = json.loads(Path("scientific-plot.json").read_text(encoding="utf-8"))
config.setdefault("mcp", {}).setdefault("servers", {})["scientific_plot"] = server
Path("opencode.scientific-plot.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
