# pi-cortecs — AGENTS.md

## Project Summary

A [Pi](https://pi.dev) **provider extension** for [Cortecs](https://cortecs.ai). It registers the
`cortecs` provider and builds the model list from Cortecs' own API, so Pi's `/model` selector,
fuzzy search, `--model` and pricing display all work against a live catalog.

It is a **provider adapter**, not a client library, not a proxy, and not a model router of its
own. Cortecs does the routing; this extension only:

1. **Discovers** the catalog — `GET https://api.cortecs.ai/v1/models`.
2. **Maps** Cortecs' shape onto Pi's `ProviderModelConfig` (context, output cap, modalities,
   reasoning flag, pricing).
3. **Derives a readable name** for each model, because Cortecs publishes none.
4. **Applies the user's routing filters** to both the listing request and every chat request,
   so what is listed is what is used.

Inference itself is delegated: `POST /v1/chat/completions`, `api: "openai-completions"`, streamed
by Pi's OpenAI-completions implementation. The extension wraps `onPayload` only to add filters.

Distribution is `npm:@rrgarcia/pi-cortecs` (scoped — the bare `pi-cortecs` name belongs to
another package) and `git:github.com/RubenRibGarcia/pi-cortecs`. The registered provider id is
plain `cortecs`; the config directory is `.pi/extensions/pi-cortecs/`.

## Architecture

```text
┌──────────────────────────────────────────────────────────────┐
│  Pi host (supplied, never bundled)                           │
│  @earendil-works/pi-coding-agent  ExtensionAPI, getAgentDir  │
│  @earendil-works/pi-ai            openAICompletionsApi       │
└───────────────────────┬──────────────────────────────────────┘
                        │ default export: cortecsExtension(pi)
┌───────────────────────▼──────────────────────────────────────┐
│  index.ts — the whole extension (one file, deliberate)       │
│                                                              │
│  entry point      registerProvider + registerCommand         │
│  config file      config.json discovery, validation, apply   │
│  display names    id → readable name                         │
│  model discovery  refreshModels: offline → network → persist  │
│  inference        streamSimple + onPayload filter injection   │
│  status           /cortecs status string                     │
└───────┬───────────────────────────────────┬──────────────────┘
        │ GET /v1/models                    │ POST /v1/chat/completions
┌───────▼───────────────┐           ┌───────▼──────────────────┐
│  Cortecs catalog API  │           │  Cortecs inference API   │
└───────────────────────┘           └──────────────────────────┘
```

### Key Design Decisions

1. **One file.** `index.ts` holds config, discovery, naming, inference and status. The sections
   are separated by `// ====` banners with a heading (`Constants`, `Cortecs API payloads`,
   `Extension config`, `State`, `Helpers`, `Display names`, `Config file`, `Model discovery`,
   `Inference`, `Status`, `Extension entry point`). New code goes in the section it belongs to;
   a new section needs a reason, not a preference.

2. **Config filters are applied twice.** `eu_native`, `allow_zero_data_retention`,
   `allowed_providers` and `quantizations` go to `GET /models` as query parameters **and** onto
   every chat request body. This is the contract, not an optimisation: a catalog filtered to
   EU-native providers must not be able to route a request to a non-EU one. Changing one side
   without the other is a bug, whatever the tests say.

3. **A broken config fails closed.** Unknown keys, wrong types and invalid JSON fail the refresh,
   which `/cortecs` reports; no catalog request is made and the last validated config stays in
   effect. `config.json` is re-read on every catalog refresh and **not** per request — that is
   why `/cortecs refresh` exists and why edits need no restart.

4. **Request compatibility is pinned.** Cortecs documents `max_tokens` (not
   `max_completion_tokens`), no `developer` role, no `store`, and no reasoning-effort parameter.
   The `COMPAT` constant encodes that. Do not "enable" any of them because Pi supports it —
   `supported_features: ["reasoning"]` becomes `reasoning: true` on the model so Pi still
   _parses_ streamed `reasoning_content`, but nothing is sent to change the thinking level.

5. **Names are derived, not fetched.** Cortecs publishes no display name, so `name` comes from
   the id via `NAME_WORDS` / `classifyNameToken` (`claude-opus4-5` → `Claude Opus 4.5`). The rules
   are: brand casing from a vocabulary, `4`+`5` → `4.5`, parameter sizes uppercase (`27B`,
   `2.4T`, `A22B`), `4o` attaches with a hyphen, and `instruct`/`it`/trailing release codes are
   dropped — unless dropping a code collides two models, in which case both keep it
   (`Mistral Small (2503)` / `Mistral Small (2603)`). A token the rules cannot classify keeps the
   raw id rather than a mangled name. Names are re-derived for a restored catalog and persisted
   with it, so an offline start shows clean names too.

6. **The catalog is persisted and restored.** `refreshModels` runs Pi's two phases: with
   `allowNetwork: false` it returns the persisted catalog (works offline), with `true` it fetches,
   maps, persists via `publish({ persist })` and returns. A failed or aborted refresh keeps the
   previously known catalog registered and rethrows so the failure is visible.

7. **The API key is sent to `/models` too.** The catalog is therefore scoped to what the key may
   use, which is why a missing key shows up as a refresh warning rather than an empty selector.

## User-Facing Surface

| Area        | Surface                                                                                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider    | id `cortecs`, name `Cortecs`, base URL `https://api.cortecs.ai/v1`, api `openai-completions`                                                                                                                                                 |
| Env         | `CORTECS_API_KEY`, `CORTECS_CURRENCY` (default `USD`), `CORTECS_MAX_OUTPUT_TOKENS` (default `32768`), `CORTECS_MANAGEMENT_API_KEY` (`/cortecs balance` only; falls back to `<agent dir>/extensions/pi-cortecs/management-key`)               |
| Login       | `pi auth login cortecs --api-key` / `/login cortecs`; a stored key beats the env var                                                                                                                                                         |
| Config file | `config.json` from `<cwd>/.pi/extensions/pi-cortecs/`, else `<agent dir>/extensions/pi-cortecs/` — first found wins, no merge, values beat env                                                                                               |
| Config keys | `currency`, `routing_fee_percent` (default 3.5), `vat_percent` (default 0), `eu_native`, `allow_zero_data_retention`, `allowed_providers`, `quantizations` (see `CONFIG_KEYS`; unknown = error)                                              |
| Commands    | `/cortecs` (status), `/cortecs balance` (project balance via management key), `/cortecs models` (name + id table), `/cortecs config` (user by default, `g` toggles project, `s` saves), `/cortecs refresh` (reload config, refetch, persist) |
| Mapping     | `context_size`→`contextWindow`, `max_output_tokens`→`maxTokens` (clamped to context and the ceiling), `input_modalities`→`input`, `supported_features`→`reasoning`, `pricing.*`→`cost` scaled by `(1 + routing_fee/100) × (1 + vat/100)`     |

## Directory Structure

```text
pi-cortecs/
├── AGENTS.md            # This file — agent-facing project reference
├── README.md            # User-facing docs (install, config, commands, limits, releases)
├── index.ts             # The provider extension — the entire shipped runtime
├── test.ts              # Dependency-free suite (node test.ts)
├── test-host-stub.ts    # Stands in for Pi's host packages during tests
├── config.example.json  # Copy to .pi/extensions/pi-cortecs/config.json
├── package.json         # pi manifest (extensions: ["./index.ts"]), peerDeps, scripts
├── package-lock.json
├── tsconfig.json        # typecheck config (noEmit, strict, noUncheckedIndexedAccess)
├── eslint.config.js     # ESLint flat config, type-aware
├── .prettierrc.json     # tabs, double quotes, 120 cols, semicolons
├── .husky/pre-commit    # lint-staged: prettier + eslint on staged files
├── cliff.toml           # conventional commits → release notes
├── codecov.yml          # coverage gates: project 90% (2% threshold), patch 80%
├── mise.toml            # git-cliff pin, same version release.yml installs
├── LICENSE              # MIT
└── .github/workflows/
    ├── ci.yml           # matrix: coverage per Node version; then merge job: lcov join + Codecov
    └── release.yml      # dispatch-driven release: notes, tarball check, tag, stage
```

There is no `src/`, no build step, and no bundler: Pi executes `index.ts` directly through Node's
type stripping. That is why `index.ts` must stay runnable as-is — no `.js` import extensions
beyond Node's rules, no `satisfies`-only type gymnastics that need a compile pass to validate at
runtime, and no runtime dependency.

## Development Workflow

```bash
npm install          # also installs the husky pre-commit hook (prepare script)
npm test             # node test.ts — the suite on its own
npm run test:coverage # the same suite under Node's V8 coverage → coverage/lcov.info
npm run check        # typecheck + lint + format:check + test, exactly what CI runs
```

`npm run check` is the definition of green. Run it before claiming anything works; `npm test`
alone does not cover types, unused code or formatting. `npm run check` does **not** measure
coverage — that is CI's job, and duplicating it locally only slows the loop down.

`npm run typecheck` and `npm run lint` need the host packages resolvable and they are **not**
installed by default (they are peers, not devDependencies):

```bash
npm install --no-save @earendil-works/pi-coding-agent @earendil-works/pi-ai
npm run typecheck
```

**Do not add the host packages to `dependencies`.** Pi supplies them at runtime through its own
module mapping; a physical copy in `node_modules` can bypass that mapping and load a second,
mismatched copy of the SDK. They belong in `peerDependencies` with `"*"` — that is also what the
[package docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)
require for `pi install` to resolve them correctly.

Verify behaviour against a real Pi when the change touches discovery, persistence or inference:

```bash
pi -e ./index.ts          # one invocation, nothing installed
pi -e ./index.ts          # then, inside the session: /cortecs, /cortecs models, /cortecs refresh
```

## Testing

`test.ts` is deliberately **dependency-free**: no test runner, no mocking library. It imports
`node:assert/strict`, registers a module resolve hook that maps Pi's host specifiers to
`test-host-stub.ts`, drives the extension factory through a stub `pi`, and replaces `fetch` with
canned Cortecs responses. Config tests use throwaway directories under the OS temp dir.

How it is built:

- A test is `test("name", async () => {...})`, collected into a `tests` array and run by a
  hand-rolled runner at the bottom of the file that prints `ok`/`FAIL`, counts failures and
  `process.exit(1)`s. There is no per-test isolation and no automatic cleanup — a test that
  leaks state breaks its successors, so use `try/finally` around anything that mutates globals
  (`fetch`, cwd, env, config files).
- The suite is **hermetic**: it sets `PI_CODING_AGENT_DIR` and `process.chdir`s into a temp
  workspace before importing the extension, so a developer's real `config.json` can never leak
  into a run. Keep that ordering; importing `./index.ts` earlier re-reads state at import time.
- `test-host-stub.ts` exists only to present the host's shapes. `@typescript-eslint/require-await`
  is switched off for `test.ts` and `test-host-stub.ts` because a stub must declare async
  signatures even when it has nothing to await. Do not "fix" those by making stubs synchronous.

Coverage already in place — extend it rather than inventing a parallel harness:

| Area          | Cases                                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registration  | provider id/name/base URL/api, empty catalog                                                                                                                      |
| Mapping       | `/models` → chat models, output-limit clamping                                                                                                                    |
| Display names | one per prettifier rule, unclassifiable-token fallback, collision handling, re-prettify on restore, `/cortecs models` table                                       |
| Persistence   | persist after refresh, offline restore, catalog retained on abort                                                                                                 |
| Config        | discovery order, unknown keys, wrong types, invalid JSON (fails closed, no request)                                                                               |
| Requests      | filter injection on the payload body                                                                                                                              |
| Status        | stored login vs env key source, key never echoed                                                                                                                  |
| Commands      | unknown `/cortecs` argument is reported                                                                                                                           |
| Balance       | management key env/file precedence, missing/unreadable key, rejected key (401/403) without echoing, malformed responses, management key kept off catalog requests |

Conventions: test names are plain sentences describing behaviour (`"keeps the release codes when
names would collide"`), assertions use `node:assert/strict`, and a new behaviour needs a test that
would fail without it — especially for the naming rules and the fail-closed config paths, which
are the two places where "looks fine" and "is correct" diverge.

### Code coverage

Coverage uses **Node's built-in V8 coverage** — no `c8`, no Istanbul, no coverage devDependency —
via `npm run test:coverage`, which is `node --test --experimental-test-coverage` with two
reporters: `lcov` into `coverage/lcov.info` (gitignored, what CI uploads) and `spec` to stdout
(the summary table).

Facts worth keeping in mind before changing that script:

- The runner is hand-rolled, so `node --test` runs `test.ts` as one test file and the suite's own
  `process.exit(1)` is what decides the run — verified: a failing suite exits `1`, a passing one
  `0`. Do not replace the custom runner with `node:test` just to get coverage.
- Node does **not** create the report's directory: a missing `coverage/` fails with `ENOENT`
  (exit 7). That is why the script `mkdir`s it first (through `node -e`, so it stays portable).
- Only files the suite imports are instrumented, so the report is `index.ts` alone. `test.ts` and
  `test-host-stub.ts` stay out of it — they are also in `codecov.yml`'s `ignore` list as a
  backstop.
- Baseline when this was added: **97.13% lines, 82.71% branches, 97.83% functions.** Branch
  coverage is the number that has room; a change that lowers it needs a test, not a threshold
  tweak.

CI runs `npm run test:coverage` on **every matrix leg**, so each report reflects the Node version
that ran the tests. A separate `coverage` job (`needs: check`) then downloads both artifacts,
merges them with `lcov --add-tracefile` (installed from apt in that job only) and uploads the one
merged file to Codecov with `flags: unittests`.

That split is deliberate and belongs to the user-facing design, not just CI plumbing:

- **Join, don't upload twice.** Two uploads under the same flag make Codecov treat the two Node
  versions as separate coverage sets for the same source file. The join job produces one report
  per commit.
- **`needs: check` covers the whole matrix**, so a red leg means no merge and no upload — a
  report is never built from a partial matrix.
- **The merge job uploads only.** The 90%/80% thresholds live in `codecov.yml` and nowhere else;
  duplicating them in shell would give two places to keep in sync.
- Artifact names are `coverage-<node>` (`coverage-24.x`), retained for a day, and
  `if-no-files-found: error` means a missing report fails the leg instead of silently shrinking
  the merged file.

`codecov.yml` is the gate: project target 90% with a 2% threshold, patch target 80%. The
repository is **private**, so the upload needs the `CODECOV_TOKEN` repository secret (Codecov's
tokenless upload is public-repos only) and `fail_ci_if_error: true` means a missing or expired
token fails CI rather than passing silently.

## Conventions

- **Language**: TypeScript, ESM only (`"type": "module"`), executed by Node's type stripping.
  Target ES2023, `moduleResolution: bundler`, `verbatimModuleSyntax`, `strict`,
  `noUncheckedIndexedAccess`. `import type` for type-only imports — `verbatimModuleSyntax`
  makes a value import of a type an error, deliberately.
- **No runtime dependencies.** `dependencies` is empty and should stay empty. `devDependencies`
  are tooling only (TypeScript, ESLint, Prettier, husky, lint-staged).
- **Error handling**: this extension parses arbitrary Cortecs JSON, so narrow from `unknown` at
  the boundary rather than casting. Failures are collected into `lastError` (via a small
  `errorText` helper) and surfaced through `/cortecs` and `ctx.ui.notify`, never swallowed, never
  echoed back with credentials in it. A failed refresh rethrows after restoring the last known
  catalog.
- **No secrets in output.** `/cortecs` reports _which source_ the inference key came from
  (`stored login (auth.json)`, environment, or none), never the key. Tests assert this.
- **Formatting**: Prettier owns it — **tabs, double quotes, 120 columns, semicolons**. Never
  hand-format; run `npm run format`. ESLint does not format: `eslint-config-prettier` disables
  every rule the two would disagree on, so a lint failure is a real code issue.
- **Linting**: typescript-eslint `recommendedTypeChecked` + `stylisticTypeChecked`, resolving
  types through the project service (`projectService: true`), so unused promises, floating
  promises and unsafe `any` are errors. Fix the code, not the rule; a rule change needs a
  comment in `eslint.config.js` explaining why, as the existing three overrides do.
- **Comments**: explain _why_, in the voice already in the file — several comments record a Pi
  or Cortecs constraint that a reader would otherwise "improve" away. Keep them when refactoring.
- **Naming**: `SCREAMING_SNAKE` module constants, `camelCase` functions and locals, `PascalCase`
  types, `interface` for parsed payload shapes (`CortecsModel`, `CortecsPricing`), and a
  `Provider`/`Entry` suffix where a name would otherwise collide with Pi's own types.

## Commit Conventions

[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), enforced socially and by
`cliff.toml` — a commit that ships a user-visible change **must** be `feat:`, `fix:`, `perf:`,
`refactor:`, `revert:` or `chore:`, because those are the only types `cliff.toml` keeps (`chore:`
under **Maintenance**, for dependency bumps and repo config). `docs:`, `test:`, `ci:`, `build:` and
`style:` are skipped and never reach a release; anything else is dropped by the catch-all parser,
so an unlisted type cannot slip into the notes under a generated heading.

```text
<type>(<scope>): <description>
```

| Type       | When                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `feat`     | New user-visible capability (a new config key, a command, a mapping) |
| `fix`      | Bug fix                                                              |
| `perf`     | Performance improvement                                              |
| `refactor` | Restructuring without behaviour change                               |
| `docs`     | README, AGENTS.md, comments only                                     |
| `style`    | Formatting only                                                      |
| `test`     | Suite changes with no production change                              |
| `chore`    | Tooling, dependency bumps, repo config → **Maintenance**             |
| `ci`       | `.github/workflows/`                                                 |
| `build`    | Package manifest, release plumbing                                   |
| `revert`   | Revert                                                               |

Scopes in use (keep to these unless a genuinely new area appears):

| Scope       | Applies to                                                  |
| ----------- | ----------------------------------------------------------- |
| `release`   | `.github/workflows/release.yml`, `cliff.toml`, `mise.toml`  |
| `ci`        | `.github/workflows/ci.yml`                                  |
| `deps`      | `package.json`, `package-lock.json` dependency changes      |
| `discovery` | `refreshModels`, catalog mapping, persistence in `index.ts` |
| `config`    | `config.json` discovery/validation, env vars                |
| `names`     | display-name derivation                                     |
| `commands`  | `/cortecs` and its subcommands                              |

Examples from this repository's history:

```text
feat(release): dispatch-driven releases with git-cliff (#6)
chore(deps): bump cross-spawn and @earendil-works/pi-coding-agent (#4)
chore(ci): pin GitHub Actions to commit SHAs
```

Breaking changes take `!` after the type/scope, or a `BREAKING CHANGE:` footer.

## Release

A release is **one dispatch of `.github/workflows/release.yml`** — Actions → **Release** → _Run
workflow_ with `version: X.Y.Z` (no leading `v`). It is the only supported path; a hand-run
`npm stage publish` skips the tag and the GitHub release and leaves the registry and the changelog
disagreeing.

Steps, in the order the workflow runs them:

1. **Validate the dispatch** — version matches `MAJOR.MINOR.PATCH[-PRE]`, `package.json` already
   says that version, `HEAD` is `origin/master`, and neither the tag nor the GitHub release
   already exists at a different commit.
2. **Require green CI** — the newest `CI` run must be `completed success` for exactly `HEAD`. A
   run still in progress fails the dispatch, so wait for it.
3. **Render the notes** with [git-cliff](https://git-cliff.org) from `cliff.toml`, and fail if
   nothing releasable exists since the last tag.
4. **Write the tarball's `CHANGELOG.md`** from those notes.
5. **Inspect the tarball** — `npm pack --dry-run --json` must ship exactly `index.ts`,
   `README.md`, `CHANGELOG.md`, `LICENSE`, `config.example.json`, `package.json`: no file missing,
   no stray file. Changing `files` in `package.json` means updating that list in the workflow too.
6. **Skip staging if the version is already on the registry** — only an approved version is
   visible to `npm view`, so this covers the retry that follows an approval. A staged-but-
   unapproved version is invisible to CI (`npm stage list` needs interactive auth), so that retry
   fails on npm's own "already staged" error instead.
7. **Tag `vX.Y.Z`** — before staging on purpose: a repository rule can refuse the tag (the
   repo's `releases` ruleset requires signed tags) and a refusal must not leave a tagless version
   waiting for approval in the staging area.
8. **Stage** the package with OIDC trusted publishing (`npm stage publish --provenance`) — no npm
   token in the repository, every tarball carries a provenance attestation.
9. **Create the GitHub release** with the rendered notes plus a "staged, not yet live" footer as
   its body, marked pre-release when the version has a `-` suffix.

**Staging is not publishing.** Approval requires proof of presence (2FA), which an OIDC token
cannot provide, so the run ends with the version in npm's staging area and a maintainer finishes
it: `npm stage list` → `npm stage approve <stage-id>` (or npmjs.com → Staged Packages). Nothing is
installable before that, which is why the release body says so. No workflow can observe the
approval — the note stays until `gh release edit` corrects it.

`dry_run` defaults to **on** and stops before the tag: notes rendered, tarball inspected, nothing
staged (`npm stage publish --dry-run`). Preview locally with:

```bash
gh workflow run release.yml --ref master -f version=0.2.0 -f dry_run=true
npm run release:notes -- v0.2.0     # git-cliff is pinned in mise.toml
```

Bump `package.json` and `package-lock.json` in a commit on `master` and let CI go green first: the
dispatch validates, it never writes to the branch.

**GitHub Releases is the changelog's single source of truth.** `CHANGELOG.md` is gitignored and
generated at publish time — there is no changelog file in the repository to keep in step. Correct
published notes with `gh release edit vX.Y.Z --notes-file <file>`, never by editing a file.

One-time npm setup: npmjs.com → the package → Settings → Trusted publishing → GitHub Actions,
repository `RubenRibGarcia/pi-cortecs`, workflow `release.yml`, no environment, **Allow npm
publish** left unticked (stage-only). `npm stage publish` is always allowed on a trusted publisher
and direct publishing is the optional extra, so leaving it off is what makes the review step
enforced rather than procedural. Trusted publishers created after 3 September 2026 default to
stage-only. Existing connections cannot be edited: to move to stage-only, delete the connection
and create it again — which is the state this workflow now requires.

`NPM_STAGE_ACCESS_TOKEN` is optional. The staging step passes it as `NODE_AUTH_TOKEN` — the only
name `setup-node`'s generated `.npmrc` reads, so the secret's own name never reaches npm — as a
fallback for a registry that declines the OIDC exchange. OIDC is attempted first and its token
replaces this one on success, so a missing secret only removes the fallback; it is not a failure.

## Guardrails

- **Never commit `CHANGELOG.md` or `release-notes.md`** — both are gitignored release artifacts.
- **Never commit `coverage/`** — it is a local artifact, regenerated by `npm run test:coverage`.
- **Never add `codecov.yml` to `files` in `package.json`.** The release tarball must stay exactly
  the six files its inspection step requires; shipping the coverage config would fail the release.
- **Never hand-edit the tarball file list.** `files` in `package.json` and the required list in
  `release.yml` must agree; change both or neither.
- **Never move the host packages into `dependencies`**, and never vendor them.
- **Never switch the release from staged back to direct publishing.** `release.yml` runs
  `npm stage publish`; `npm publish` removes the maintainer's 2FA review, and ticking **Allow npm
  publish** on the trusted publisher removes the guarantee that made the review real.
- **Never weaken `COMPAT`** to send a parameter Cortecs does not document (`max_completion_tokens`,
  `developer`, `store`, `reasoning_effort`).
- **Never apply a config filter to only one side** — catalog query and chat body must agree.
- **Never let a config error pass silently.** Unknown keys and bad types fail the refresh; that is
  the design, and `/cortecs` is where it surfaces.
- **Never print or log the API key**, in code, tests or `/cortecs` output. The same applies to the
  management key, which must never be sent to `/models` or `/chat/completions` and must not live in
  `config.json`.
- Don't reformat, reorder or "tidy" `index.ts` sections as a drive-by; the file's shape is
  load-bearing for review.
- Don't add a test framework, a bundler, or a build step without being asked.
- Don't swap the coverage producer (Node's built-in V8 coverage) for `c8`, Istanbul or a
  `node:test` migration without being asked; the zero-dependency suite is the point.
- Don't lower a `codecov.yml` target to make a red check green. Add the test the change lacks.
- `master` is the integration branch and the release prerequisite. Don't rewrite its history, and
  don't force-push it.
