# @rrgarcia/pi-cortecs

A [Pi](https://pi.dev) provider extension for [Cortecs](https://cortecs.ai). It registers the
`cortecs` provider and builds its model list from the Cortecs API:

| Endpoint                               | Purpose                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `GET https://api.cortecs.ai/v1/models` | Chat catalog: ids, context size, max output, modalities, features, pricing |

Inference uses `POST /v1/chat/completions` (`api: "openai-completions"`).

## Install

```bash
pi install npm:@rrgarcia/pi-cortecs                          # from npm
pi install git:github.com/RubenRibGarcia/pi-cortecs          # from git
pi install ./pi-cortecs                                      # from a local checkout
pi -e ./pi-cortecs/index.ts                                  # one invocation, nothing installed
```

Then `/reload` in a running session, or restart Pi.

The npm name `pi-cortecs` belongs to another package, which is why this one is scoped. The
provider id it registers is still plain `cortecs`, and its config directory is still
`.pi/extensions/pi-cortecs/`.

## Setup

```bash
export CORTECS_API_KEY=...           # inference key
pi
```

The inference key can also be stored inside Pi: `/login cortecs` (or
`pi auth login cortecs --api-key`). A stored key takes precedence over `CORTECS_API_KEY`, and
`/cortecs` reports which source is in effect.

Pick a model with `/model` (`cortecs/…`), or run
`CORTECS_API_KEY=... pi --model cortecs/<model-id>`.

## Configuration

| Variable                     | Default | Meaning                                                                                                                                                                                    |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CORTECS_API_KEY`            | –       | Inference key. Also sent to `/models`, so the catalog is scoped to what the key may use.                                                                                                   |
| `CORTECS_MANAGEMENT_API_KEY` | –       | Management key used only by `/cortecs balance` (needs `read:billing.balance`). Falls back to `<agent dir>/extensions/pi-cortecs/management-key`. Never sent to `/models` or chat requests. |
| `CORTECS_CURRENCY`           | `USD`   | Currency requested for pricing (`/models?currency=`). Prices are per 1M tokens, matching Pi's cost units. Overridden by `currency` in `config.json`.                                       |
| `CORTECS_MAX_OUTPUT_TOKENS`  | `32768` | Ceiling for the per-model output limit. Cortecs often reports `max_output_tokens` equal to the whole context window, which is not a usable request cap.                                    |

## Config file

Optional. The extension reads `config.json` from, in order:

1. `<cwd>/.pi/extensions/pi-cortecs/config.json` (project)
2. `<agent dir>/extensions/pi-cortecs/config.json` (`~/.pi/agent` by default)

The first file found wins. There is no merge. Values override environment variables. The file is
re-read on every catalog refresh, so edit it and run `/cortecs refresh` (no restart needed); it is
not re-read per request.

```json
{
	"currency": "USD",
	"routing_fee_percent": 3.5,
	"vat_percent": 0,
	"eu_native": true,
	"allow_zero_data_retention": true,
	"allowed_providers": ["nebius", "google"],
	"quantizations": ["fp8"]
}
```

See [`config.example.json`](./config.example.json).

| Key                         | Type     | Default                            | Effect                                                                                       |
| --------------------------- | -------- | ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `currency`                  | string   | `CORTECS_CURRENCY`, else `USD`     | Pricing currency requested from `/models`. Overrides `CORTECS_CURRENCY`.                     |
| `routing_fee_percent`       | number   | `3.5`                              | Cortecs routing fee added to reference prices. Must be `>= 0`.                               |
| `vat_percent`               | number   | `0`                                | VAT applied on top of usage plus routing fee (e.g. `23` for Portugal). Must be `>= 0`.       |
| `eu_native`                 | boolean  | unset — filter not sent            | Only providers based and regulated in the EU.                                                |
| `allow_zero_data_retention` | boolean  | unset — filter not sent            | Only providers offering zero data retention.                                                 |
| `allowed_providers`         | string[] | `[]` — no provider restriction     | Restrict to models available on at least one listed provider. Sent as repeated query params. |
| `quantizations`             | string[] | `[]` — no quantization restriction | Restrict to endpoints with a matching quantization (`fp8`, `int4`, …).                       |

A key left out is not sent at all, so the default is whatever Cortecs does when the parameter is
absent — the extension only falls back itself for `currency`.

`routing_fee_percent` and `vat_percent` scale the prices mapped into Pi's model `cost` (all of
input, output and cache read/write) so session cost estimates approximate the effective Cortecs
charge: `(1 + routing_fee_percent / 100) × (1 + vat_percent / 100)`. With Cortecs' 3.5% fee and
23% Portuguese VAT that is `1.035 × 1.23 = 1.27305`. The adjustment is applied when the catalog is
fetched, so after editing either key run `/cortecs refresh` (or save from `/cortecs config`).
`/cortecs` status shows the active factor and percentages.

Filter keys are applied twice: as `GET /models` query parameters, and as fields on every chat
request body. Listing and routing therefore agree — a `eu_native` catalog cannot silently route
to a non-EU provider.

A broken config fails closed: unknown keys, wrong types and invalid JSON fail the refresh (reported
by `/cortecs`) and no catalog request is made, while the last validated config stays in effect.

## Commands

- `/cortecs` — catalog status: model count, pricing currency, effective filters and the
  config file supplying them, resolved inference-key source (`stored login (auth.json)`,
  environment, or none), last refresh, last error.
- `/cortecs balance` — fetch and print the project balance (`current_balance` and currency)
  from Cortecs' management API. Needs a management API key: set `CORTECS_MANAGEMENT_API_KEY` or
  write the key to `<agent dir>/extensions/pi-cortecs/management-key` (the env var wins). The key
  is used only for this request and is never sent to `/models` or chat. Display only — no caching
  or low-balance warnings. A missing key, a rejected key (401/403, e.g. missing
  `read:billing.balance`), or a malformed response is reported as an error without echoing the
  key.
- `/cortecs models` — the whole catalog as display name next to the id you type.
  `/model cortecs/…` still takes the id.
- `/cortecs config` — interactive panel over the same keys `config.json` holds. It opens on
  the user config (`<agent dir>/extensions/pi-cortecs/config.json`); `g` switches to the
  project config (`<cwd>/.pi/extensions/pi-cortecs/config.json`) and back, reloading that
  file's values and naming it in the panel header. Each key is shown under a human label with
  its JSON key as a hint; Enter cycles booleans (`unset` / `on` / `off`), text and list keys
  open a single-line input, `s` saves the selected file and refreshes the catalog, Esc discards
  the edits. Values edited in the panel are marked `*` until saved or the scope is switched.
  Saving applies the same values to the catalog query and to chat requests. Needs TUI mode; a
  broken config file is reported instead of being overwritten.
- `/cortecs refresh` — reload `config.json`, refresh the catalog over the network, and persist it.

Argument completion suggests `balance`, `config`, `models` and `refresh` after `/cortecs `. An
unrecognised argument is reported instead of silently showing the status.

## Model names

Cortecs publishes no display name, so the extension derives one from each id (see
`NAME_WORDS` and `classifyNameToken` in `index.ts`):

```text
claude-opus4-5                      Claude Opus 4.5
gpt-4o                              GPT-4o
gpt-4.1-mini                        GPT 4.1 Mini
gemini-4-hydrogen                   Gemini 4 Hydrogen
gemma-4-26b-a4b-it                  Gemma 4 26B A4B
kimi-k2.6                           Kimi K2.6
qwen3.8-2.4t-a95b                   Qwen3.8 2.4T A95B
mistral-small-3.2-24b-instruct-2506 Mistral Small 3.2 24B
```

Rules: brand casing comes from a vocabulary (`GPT`, `GLM`, `MiniMax`, `Qwen`); `4`+`5` becomes
`4.5`; parameter sizes stay uppercase (`27B`, `2.4T`, `A22B`); `4o` attaches with a hyphen;
`instruct`/`it` and trailing release codes (`2506`, `1017`) are dropped. When dropping a code would
make two models share a name, both keep it: `Mistral Small (2503)` and `Mistral Small (2603)`.

A token the rules cannot classify keeps the raw id rather than a mangled name. Unknown _words_ are
just capitalized, so a new family stays readable without a vocabulary edit.

The display name is what `/model` shows in its `Model Name:` line and what fuzzy search and
`--model` match (`--model "opus 4.5"` works). It does not replace the id: Pi labels selector rows
with the id, and the id is the value sent to `/chat/completions`. Names are re-derived for the
catalog restored offline, and persisted with it.

`/cortecs models` is the readable listing:

```text
Cortecs: 106 models
Claude Opus 4.5                     claude-opus4-5
GPT-4o                              gpt-4o
```

## How discovery works

`refreshModels` runs in the two phases Pi prescribes:

1. Offline phase: return the catalog persisted in Pi's model store (works without network).
2. Network phase: reload `config.json`, fetch `/models` with the configured filters, map it,
   persist it, and publish it.

Model mapping from `/models`:

- `context_size` → `contextWindow`; `max_output_tokens` → `maxTokens`, clamped to the context
  window and `CORTECS_MAX_OUTPUT_TOKENS`.
- `input_modalities` → `input` (`text`, plus `image` when declared). Models without `text` in
  `output_modalities` are skipped.
- `supported_features` containing `reasoning` → `reasoning: true`.
- `pricing.input_token` / `output_token` / `cache_read_cost` / `cache_write_cost` → `cost`.
- `id` → `name`, derived by the display-name rules above; Cortecs publishes no name of its own.

Request compatibility is pinned to what Cortecs documents for `/chat/completions`: `max_tokens`
(not `max_completion_tokens`), no `developer` role, no `store`, and no `reasoning_effort`.

Streaming is delegated to Pi's OpenAI-completions implementation; the extension only wraps
`onPayload` to add the configured filters, and chains any handler that was already installed.

## Known limitations

- **Thinking levels do not change the request.** `/chat/completions` exposes no reasoning-effort
  or thinking-budget parameter, so Pi sends none. Models reported as reasoning-capable still
  stream `reasoning_content`, which Pi displays.
- **The first catalog needs a network refresh.** Interactive startup refreshes and persists the
  catalog. `pi --list-models` and print mode (`pi -p`) restore the persisted catalog only, so run
  Pi once interactively (or `/cortecs refresh`) before relying on those modes.
  `pi update --models` does not cover extension providers.
- **A missing `CORTECS_API_KEY` surfaces as a refresh warning** ("Could not refresh cortecs"),
  because the provider stays registered but unconfigured.

## Layout

```text
pi-cortecs/
├── package.json         # pi manifest: extensions: ["./index.ts"], pi-package keyword
├── index.ts             # the provider extension
├── config.example.json  # copy to .pi/extensions/pi-cortecs/config.json
├── LICENSE              # MIT
├── test.ts              # dependency-free suite (node test.ts)
├── test-host-stub.ts    # stands in for Pi's host packages during tests
├── eslint.config.js     # ESLint flat config (type-aware)
├── .prettierrc.json     # Prettier config
├── .husky/pre-commit    # lint-staged hook
├── cliff.toml           # changelog rules: conventional commits → release notes
├── codecov.yml          # coverage statuses: project 90%, patch 80%
├── mise.toml            # git-cliff pin, the version release.yml installs
├── .github/workflows/   # ci.yml: checks + coverage upload; release.yml: release dispatch + npm staging
└── tsconfig.json        # typecheck configuration
```

## Development

```bash
npm install         # devDependencies: TypeScript, ESLint, Prettier, husky, lint-staged
npm test            # or node test.ts — run the suite on its own
npm run test:coverage  # the same suite under Node's V8 coverage, writes coverage/lcov.info
npm run check       # typecheck + lint + format:check + test, as CI runs them
```

The suite drives the extension factory through a stub `pi`, maps Pi's host packages to
`test-host-stub.ts`, and replaces `fetch` with canned Cortecs responses. It covers catalog
mapping, config discovery and validation, request-body filters, persistence, abort and error
paths without a network or an API key. Display names have their own cases: one per prettifier
rule, the unparseable-token fallback, collision handling, re-prettified restore, and the
`/cortecs models` table.

`npm run typecheck` needs the peer packages resolvable, and `npm run lint` resolves types through
the same tsconfig (type-aware rules, so `@typescript-eslint/*` checks run against real types):

```bash
npm install --no-save @earendil-works/pi-coding-agent @earendil-works/pi-ai
npm run typecheck
```

Do not add the host packages to `dependencies`: Pi supplies them, and a physical copy can bypass
its module mapping.

### Code coverage

`npm run test:coverage` runs the same suite under Node's built-in V8 coverage — no coverage
dependency — and writes `coverage/lcov.info` (gitignored) plus a summary table. It goes through
`node --test`, so the suite's own exit status still decides the run: a failing test fails the
command.

```text
index.ts | 97.13 | 82.71 | 97.83 | 348 407-408 423 ...
all files | 97.13 | 82.71 | 97.83 |
```

Only files the suite imports are instrumented, so the report is `index.ts` — the shipped
extension — and not the suite that measures it.

CI runs that command on **every matrix leg**, so the report reflects the Node version that ran
the tests, then a separate `coverage` job downloads both reports, joins them with
`lcov --add-tracefile` and uploads the single merged file to [Codecov](https://codecov.io).
Joining rather than uploading twice is what keeps one report per commit: Codecov would otherwise
see two flag sets for the same source. The join job needs every leg, so a report is never built
from a partial matrix.

[`codecov.yml`](./codecov.yml) is what makes it a gate: the project target is 90% with a 2%
threshold, patch coverage on a pull request is 80%. The repository is private, so the upload needs
the `CODECOV_TOKEN` secret — Codecov's tokenless upload only covers public repositories, and a
missing token fails the job instead of passing quietly.

### Linting and formatting

ESLint runs typescript-eslint's `recommendedTypeChecked` and `stylisticTypeChecked` presets — the
async-heavy provider code is why type information is enabled (`no-floating-promises`,
`await-thenable`, unsafe-`any` checks). `test.ts` and `test-host-stub.ts` switch off
`require-await`: test doubles must present the host's async signatures even when a stub has
nothing to await.

Prettier owns formatting and ESLint does not: `eslint-config-prettier` turns off every rule they
would disagree on, so the two never fight over the same line. Style is tabs, double quotes, 120
columns, semicolons — the style the code was already written in.

```bash
npm run lint          # eslint .
npm run lint:fix      # eslint . --fix
npm run format        # prettier --write .
npm run format:check  # prettier --check .
```

A `pre-commit` hook (husky + lint-staged) formats staged files and lints staged TypeScript before
the commit lands; `npm install` installs it through the `prepare` script. CI runs the same checks
on Node 24 and 26 for every push to `master` and every pull request.

## Publishing

Everything the [package docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)
require is in place:

- `pi.extensions` manifest, `pi-package` keyword (gallery eligibility), and a `CHANGELOG.md` in the
  tarball whose `## [X.Y.Z]` heading matches `version` — generated from the release notes at
  publish time, not committed (see [Releases](#releases)).
- Host packages declared in `peerDependencies` with `"*"` and absent from `dependencies`.
- `license`, `author`, `repository`, `homepage`, `bugs` and a `LICENSE` file; `files` ships
  `index.ts`, `README.md`, `CHANGELOG.md`, `LICENSE` and `config.example.json`.

To cut a release, dispatch the **Release** workflow — see [Releases](#releases). A hand-run
`npm login && npm pack --dry-run && npm stage publish` still works and applies the same `files`
list and `prepublishOnly` check, but it skips the tag and the GitHub release, leaving the registry
and the changelog disagreeing. A scoped package is private by default;
`publishConfig.access: "public"` in `package.json` keeps it public without `--access public`.
Verify an install with `pi install npm:@rrgarcia/pi-cortecs` — after the staged version has been
approved, since a staged version is not installable yet.

### Releases

A release is one dispatch of `.github/workflows/release.yml` — Actions → **Release** → _Run
workflow_, with `version: X.Y.Z` (no leading `v`). It refuses to run unless `HEAD` is
`origin/master`, `package.json` already says `X.Y.Z`, and the newest **CI** run succeeded for
exactly that commit. It then renders the notes from conventional commits with
[git-cliff](https://git-cliff.org) (`cliff.toml`), writes the tarball's `CHANGELOG.md`, creates the
annotated tag `vX.Y.Z`, **stages** the package on npm with OIDC
[trusted publishing](https://docs.npmjs.com/trusted-publishers) — no npm token in the repository,
and every tarball carries a provenance attestation — and finally creates the GitHub release with
those notes as its body, marked as staged.

Bump the version in a commit on `master` first (`package.json` and `package-lock.json`) and let CI
go green: the dispatch validates, it never writes to the branch.

```bash
gh workflow run release.yml --ref master -f version=0.2.0 -f dry_run=true
npm run release:notes -- v0.2.0    # the same notes locally; git-cliff is pinned in mise.toml
```

`dry_run` defaults to on and stops before the tag: notes rendered, tarball inspected, nothing
staged. Uncheck it, or pass `-f dry_run=false`, to release. The dry run stages into a throwaway
build (`npm stage publish --dry-run`), so it exercises the real command without touching npm.

GitHub Releases is the changelog's single source of truth: a commit that ships a user-visible
change must be `feat:`, `fix:`, `perf:`, `refactor:`, `revert:` or `chore:` — `docs:`, `test:`,
`ci:`, `build:` and `style:` never reach a release. Correct published notes with
`gh release edit vX.Y.Z --notes-file <file>`; there is no changelog file in the repository to keep
in step.

#### Approval: the release is staged, not live

The workflow runs `npm stage publish`, so the version lands in npm's staging area and nothing is
installable yet. Approval needs proof of presence, which an OIDC token cannot provide, so it is
yours to do — with 2FA, from a terminal or from npmjs.com:

```bash
npm stage list                       # find the stage id for the version
npm stage view <stage-id>            # dist-tag, shasum, publisher
npm stage download <stage-id>        # inspect the tarball
npm stage approve <stage-id>         # publishes it for real
npm stage reject <stage-id>          # or discard it
```

The GitHub release body says **staged, not yet live**, because the release object is created by the
run that stages and no workflow can see your approval. After approving, either leave the note (the
version is live and the wording is historical) or correct it with
`gh release edit vX.Y.Z --notes-file <file>`.

A re-dispatch before approval fails on npm's own "already staged" error: `npm view` only sees
published versions and `npm stage list` needs interactive auth, so CI cannot detect a staged
version. Approve or reject it first, then re-dispatch — an approved version is skipped by the stage
step, so that retry finishes.

One-time setup, npm side — npmjs.com → the package → Settings → Trusted publishing, GitHub
Actions:

- repository `RubenRibGarcia/pi-cortecs`, workflow filename `release.yml`, no environment.
- leave **Allow npm publish** unticked. `npm stage publish` is always allowed on a trusted
  publisher; direct publishing is the optional extra, and leaving it off is what makes the review
  step enforced rather than procedural. Trusted publishers created after 3 September 2026 default
  to exactly this; older connections cannot be edited, so delete the connection and create it
  again with only staged publishing allowed.

One-time setup, GitHub side: nothing is required. `contents: write` on the release job covers the
tag and the release, and with no release PR there is no Actions-created pull request to allow.
`NPM_STAGE_ACCESS_TOKEN` is optional — the staging step passes it as `NODE_AUTH_TOKEN`, which
`setup-node`'s `.npmrc` reads, as a fallback for a registry that declines the OIDC exchange; OIDC
is attempted first and its token replaces it when it succeeds, so a missing secret changes nothing.
Provenance needs a public repository; a private one publishes without an attestation.

The release job refuses a version that disagrees with `package.json`, inspects `npm pack --dry-run`
for the six files `files` promises, and skips staging when that version is already published — so a
retry after an approval finishes instead of failing.

## License

[MIT](./LICENSE) © Ruben Ribeiro Garcia
