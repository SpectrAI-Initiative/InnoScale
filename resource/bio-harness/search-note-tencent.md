# Search in this image

The active web search tool in this session is `web_search` (backed by Tencent Cloud Yuanbao Search / SearchPro). The case-local relay `deepseek_search` and built-in `websearch` that AGENTS.md may name are disabled in this session: wherever AGENTS.md says `deepseek_search` or `websearch`, use `web_search`.

- Parameters: `query` (required, concise keywords work best), optional `count` (default `10`, snapped to `10`/`20`/`30`/`40`/`50`), optional `mode` (`0`=web default, `1`=vertical authoritative, `2`=mixed), and optional `site` (domain filter such as `"patents.google.com"`).
- Each result returns title, URL, site, date, score, and an extracted page passage. When you need full text beyond the excerpt, follow it with `webfetch` or `python bio_tools.py fetch`.
- Everything else AGENTS.md says about searching still holds: prefer primary sources, and prefer `python bio_tools.py` (`oa`, `paper`, `findpaper`, `assets`, `patent`, `db`) for literature, patents, and databases because those reach publishers and registries directly.
