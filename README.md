# night-crew

An [Omega](https://www.npmjs.com/package/@future-agi/omega-sdk) agent team that fixes safe technical-debt issues overnight and leaves you a morning report with pull requests ready for review. It never pushes to the base branch, never merges, and never touches dependency or configuration files on its own.

## How it works

Each night run is a cycle of five stages, orchestrated as an Omega workflow (`defineWorkflow` + `AgentWorkflowRunner`) whose checkpoints are written atomically to `runs/checkpoint.json`:

| Stage | Role | What it does |
| --- | --- | --- |
| Scout | Scout | Fetches every open SonarQube issue for `SONAR_PROJECT_KEY` and de-duplicates them into the night's queue. |
| Triage | Triage | Scores each issue. Only `BUG`/`CODE_SMELL` issues with `MINOR`/`MAJOR` severity, at most 2 touched files, and no dependency/config file are safe. Everything else goes to "Needs you" with a one-line reason. |
| Fixer | Fixer | For each safe issue, runs its six-step job through steps 1–3: **claim**, **branch** (`night-crew/<issue>`), **fix** (headless `tirion` in a local clone, then diff validation and a commit). |
| Gatekeeper | Gatekeeper | Runs steps 4–6: **test** (`TARGET_TEST_COMMAND` in the clone with the crew's secrets stripped from the environment), **publish** (pushes only the `night-crew/...` branch), **pull-request** (draft PR, wait for SonarQube analysis of that PR, mark ready only if tests passed and the quality gate is `OK`; otherwise close the PR, delete the remote branch and record why). |
| Reporter | Reporter | Writes `runs/morning-report.md` and, when `DISCORD_WEBHOOK_URL` is set, posts a short version to Discord. |

### Safety guarantees

- **Base branch is never pushed to and nothing is ever merged.** Only `night-crew/...` branches are pushed, and the branch name is asserted before every push or delete.
- **Draft-first PRs.** In `GATE_MODE=pr` a PR is opened as a draft and only marked ready for review after the target tests pass *and* SonarQube's quality gate for that PR is `OK`. On failure the PR is closed and the remote branch deleted. Marking ready uses the GraphQL `markPullRequestReadyForReview` mutation because GitHub's REST API silently ignores `draft: false`.
- **Small, boring diffs.** Triage rejects issues estimated to touch more than 2 files or any dependency/config file (lockfiles, `package.json`, `tsconfig*`, `*.config.*`, CI files, `Dockerfile`, `.env*`, `sonar-project.properties`, `pom.xml`, `Makefile`, and other yaml/toml/ini/properties files). The Fixer re-checks the *actual* changed files against the same rules after Tirion runs; an unsafe diff is reset and the job discarded without retrying.
- **Tests before any push.** A failing or timed-out `TARGET_TEST_COMMAND` fails the job before anything reaches GitHub.
- **Secrets stay out of logs, reports, git URLs and child processes.** Tokens are redacted from the log and report, passed to git through an askpass helper instead of the URL/argv, and removed from the environment of target tests and Tirion.
- **Dry run pushes nothing.** `--dry-run` commits locally and records what *would* happen; no push, no PR, no remote branch deletion, no verdict recorded.

## Requirements

- Node.js 20+
- A target repository on GitHub with a SonarQube Cloud project (or SonarQube Developer Edition+ / self-hosted with PR analysis)
- A headless `tirion` binary on `PATH` (or `TIRION_BIN`) that can run with `-C <dir> --access workspace --prompt-permission-mode auto-approve-ask --format result-json --output-last-message <file> --timeout <s> --prompt <prompt>`

### GitHub token

Set `GITHUB_TOKEN` to a fine-grained PAT (or classic PAT with `repo` scope) that has:

- **Contents: read/write** — clone, push `night-crew/...` branches, delete them on rejection
- **Pull requests: read/write** — create draft PRs, close PRs, and mark ready via GraphQL

The token must be allowed to push branches and open PRs in the target repository. Branch protection on the base branch is fine because the base branch is never pushed to. `TARGET_REPO_URL` must point at a GitHub `owner/repo` (https, ssh, or `git@github.com:owner/repo.git`) because the Gatekeeper derives `owner/repo` from it for API calls. Set `GITHUB_API_URL` only for GitHub Enterprise Server (e.g. `https://github.example.com/api/v3`).

### SonarQube

Set `SONAR_HOST_URL` (default `https://sonarcloud.io`), `SONAR_ORG`, `SONAR_PROJECT_KEY` and `SONAR_TOKEN`. PR analysis requires SonarCloud or SonarQube Developer Edition+, and the target repository's CI must actually run a Sonar analysis for pull requests (SonarCloud automatic analysis or a scanner step with `sonar.pullrequest.*`). Otherwise the Gatekeeper polls until `SONAR_ANALYSIS_TIMEOUT_MS` (default 10 minutes) and discards the job.

## Configuration

Copy `.env.example` to `.env` and fill it in. Values already present in the environment are not overridden by `.env`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `TARGET_REPO_URL` | yes | — | URL of the repository to fix. |
| `TARGET_BASE_BRANCH` | no | `main` | Base branch; never pushed to or merged. |
| `TARGET_TEST_COMMAND` | yes at run time | — | Command run in the clone to verify the fix, e.g. `npm test`. |
| `TARGET_TEST_TIMEOUT_MS` | no | `600000` | Timeout for the test command. |
| `SONAR_HOST_URL` | no | `https://sonarcloud.io` | SonarQube Web API base URL. |
| `SONAR_ORG` | yes | — | SonarQube organization key. |
| `SONAR_PROJECT_KEY` | yes | — | SonarQube project key. |
| `SONAR_TOKEN` | yes | — | Token with analysis + project browse rights. |
| `SONAR_ANALYSIS_TIMEOUT_MS` | no | `600000` | How long to wait for a branch/PR analysis. |
| `SONAR_POLL_INTERVAL_MS` | no | `15000` | Poll interval while waiting for the gate. |
| `GITHUB_TOKEN` | yes | — | Token with contents + pull requests read/write. |
| `GITHUB_API_URL` | no | `https://api.github.com` | GitHub REST base URL (Enterprise Server only). |
| `GATE_MODE` | no | `pr` | `pr`: draft PR gate flow; `branch`: wait for branch gate, no PR opened. |
| `DISCORD_WEBHOOK_URL` | no | — | Webhook for the short morning report. |
| `RUN_HOURS` | no | `6.5` | Deadline for `--night` loops, measured from the run's start. |
| `POLL_MINUTES` | no | `15` | Sleep between cycles in `--night` mode. |
| `MAX_ATTEMPTS_PER_ISSUE` | no | `3` | Failed attempts per issue before it is left for a human. |
| `MAX_FIXES_PER_NIGHT` | no | `0` | Maximum issues started per night (`0` = unlimited). Remaining safe issues are skipped with a log line. |
| `TIRION_BIN` | no | `tirion` | Headless Tirion executable. Bare names stay on `PATH`; a path (`./bin/tirion`) is resolved to an absolute path once at load. |
| `TIRION_ACCESS` | no | `workspace` | `--access` passed to Tirion. |
| `TIRION_PERMISSION_MODE` | no | `auto-approve-ask` | `--prompt-permission-mode` passed to Tirion. |
| `TIRION_TIMEOUT_MS` | no | `900000` | Timeout for one Tirion run. |
| `CREW_CLONE_DIR` | no | `var/clones/target` | Local clone of the target repository (gitignored). Resolved once to an absolute path from the project root and passed as-is to git and to tirion's `-C`. |
| `RUNS_DIR` | no | `runs` | State, logs, reports and verdict memory (gitignored). Resolved once to an absolute path from the project root. |

## Usage

```bash
npm install
npm run typecheck
npm test

# Validate config and run one cycle without pushing or opening PRs
npm run crew -- --dry-run

# Run one cycle for real
npm run crew

# Keep looping every POLL_MINUTES until RUN_HOURS elapse, then report
npm run crew -- --night

# Live smoke check: Scout -> Triage -> Fixer on one real issue, no push
npm run smoke
```

### CLI flags

- `--dry-run` — commit locally only; pushes nothing, opens no PR, waits on no gate, records no verdict.
- `--night` — loop cycles every `POLL_MINUTES` until `RUN_HOURS` after the run started (or a stop signal), refreshing the queue from SonarQube each cycle and skipping issues with a recorded verdict.
- Unknown arguments fail immediately.

### Stopping and resuming

- **Ctrl-C / `SIGTERM`** — the CLI logs the stop, finishes the current safe point, writes the morning report and leaves `runs/state.json` resumable. A second signal exits immediately. The exit code is 130.
- **`scripts/pull-the-plug.sh`** — stops a running crew process found via `runs/crew.lock`: sends `SIGTERM`, waits up to `PLUG_WAIT_SECONDS` (default 30), and removes stale locks left by dead processes. `--force` sends `SIGKILL` if it is still alive (state and job files are crash-safe).
- **Resuming** — simply run `npm run crew` again. The run state records the current stage, the Omega workflow resumes from `runs/checkpoint.json` instead of redoing finished stages, and each job resumes at its first unfinished step. Work already committed on a `night-crew/...` branch is reused instead of invoking Tirion again, and an already-open PR for the branch is reused rather than opening a second one.

### Failures and retries

- SonarQube HTTP 429 responses honour `Retry-After`; 5xx responses use exponential backoff (3 retries by default in the client).
- If a cycle fails with HTTP 429, the crew backs off (60 s, doubling, capped by `POLL_MINUTES` with a 1-minute floor) and retries. In single-run mode it gives up after 3 backoffs; in `--night` mode it keeps backing off until the deadline.
- A failing job is retried on later cycles until `MAX_ATTEMPTS_PER_ISSUE`, then recorded as failed in verdict memory (`runs/memory.json`) and surfaced under "Needs you" in the report.
- Verdicts from previous nights (`fixed`, `discarded`, `needs_you`, `failed`) are stored with Omega's `FileMemoryStore` so later nights skip issues that were already handled instead of reworking them blindly.

## Outputs (`RUNS_DIR`, default `runs/`)

| Path | Contents |
| --- | --- |
| `state.json` | Run state: night, stage, queue, triage results, heartbeat, cycle errors. |
| `jobs/<issue>.json` | Per-issue job with its six numbered steps, attempts, errors and step data. |
| `checkpoint.json` | Last Omega workflow checkpoint while a cycle is in progress; cleared on success. |
| `morning-report.md` | Full report: summary counts, issues found, fixed PR links, rejected jobs and reasons, gate status, stop/resume events, needs-you list, honest notes. Redacted. |
| `night-shift.log` | Timestamped, redacted log of every role's actions. |
| `memory.json` | Durable verdict memory across nights. |
| `last-message.txt` | Last summary line from the most recent Tirion run. |

## Development

- `npm test` / `npm run test:coverage` — Vitest suite. Tests use fake GitHub/Sonar clients, an in-memory emulated git remote (local `git push` can fail with `EXDEV` in sandboxes), and a fake `tirion` script; no live GitHub, SonarQube or Tirion calls are made.
- `npm run typecheck` — `tsc --noEmit`.
- `src/smoke.ts` and `src/cli.ts` are excluded from coverage; all crew logic lives in testable modules under `src/crew/`, `src/integrations/`, `src/state/` and `src/memory.ts`.

## Known limitations

- The crew never merges and never edits dependency/config files; those always require a human.
- PR gate mode depends on the target repository's CI producing a SonarQube analysis for the pull request; without it, jobs time out waiting for the gate and are discarded (PR closed, branch deleted).
- The optional narrative summary (`NIGHT_CREW_LLM=1`) is disabled by default; the deterministic morning report is the source of truth.
