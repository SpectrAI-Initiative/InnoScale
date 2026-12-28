# Search in this image

The search tool here is `websearch`, OpenCode's own. The case-local relay `deepseek_search` that
AGENTS.md names is not configured in this session and no tool of that name is offered to you:
wherever AGENTS.md says `deepseek_search`, use `websearch`.

- It takes one argument, `query`, and answers with the URL, title, publication time and page text of
  each result. There is no `need_content` switch: when you need more of a page than the result gives,
  follow it with `webfetch` or `python bio_tools.py fetch`.
- Everything else AGENTS.md says about searching still holds: prefer primary sources, and prefer
  `python bio_tools.py` (`oa`, `paper`, `findpaper`, `assets`, `patent`, `db`) for literature,
  patents and databases, because those reach the publishers and registries directly.
