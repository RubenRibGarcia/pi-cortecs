# Changelog

## [0.1.0]

- Initial release: `cortecs` provider for Pi with model discovery from `/v1/models`, a
  persisted catalog for offline and non-interactive startup, and `/cortecs` status and
  refresh commands.
- Optional `config.json` in `.pi/extensions/pi-cortecs/` (project) or the agent directory:
  `currency`, `eu_native`, `allow_zero_data_retention`, `allowed_providers`,
  `quantizations`. Filters apply to both the catalog query and chat request bodies.
- Readable model names: ids like `claude-opus4-5`, `gpt-4o` and `qwen3.8-2.4t-a95b` carry a
  derived display name (`Claude Opus 4.5`, `GPT-4o`, `Qwen3.8 2.4T A95B`) used by `/model`'s
  `Model Name:` line, fuzzy search and `--model` matching. A token the rules cannot classify keeps
  the raw id, and a dropped release code returns when two models would otherwise share a name.
- `/cortecs models` lists the catalog as display name next to the id. An unrecognised `/cortecs`
  argument is reported instead of silently showing the status.
