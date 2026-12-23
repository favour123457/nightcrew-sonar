# night-crew morning report — 2026-12-21

Generated: 2026-12-21T09:00:07.403Z

## Summary

- Issues found: 7
- Safe for the crew: 7
- Needs a human from triage: 0
- Fixed: 7
- Rejected/discarded: 1
- Failed (will not retry past the attempt cap): 0
- Still in progress: 0

## Issues found (7)

- `AaKOYE3usHYeWLqgvFXR` CODE_SMELL MAJOR `typescript:S8786` at `src/integrations/github.ts:141` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- `AaKOYE30sHYeWLqgvFXT` CODE_SMELL MAJOR `typescript:S8786` at `src/config.ts:164` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- `AaKOYE37sHYeWLqgvFXU` CODE_SMELL MINOR `typescript:S7737` at `tests/helpers/fake-remote.ts:22` — Do not use an object literal as default for parameter `remote`.
- `AaKOYE3asHYeWLqgvFXM` CODE_SMELL MAJOR `typescript:S8786` at `src/state/steps.ts:57` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- `AaKOYE18sHYeWLqgvFXL` CODE_SMELL MAJOR `typescript:S8786` at `src/state/store.ts:67` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- `AaKOYE3osHYeWLqgvFXP` CODE_SMELL MAJOR `typescript:S8786` at `src/integrations/sonar.ts:213` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
- `AaKOYE30sHYeWLqgvFXS` CODE_SMELL MAJOR `typescript:S8786` at `src/config.ts:148` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.

## Fixed (7)

- **AaKOYE30sHYeWLqgvFXS (`typescript:S8786` at `src/config.ts:148`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/9
  - Commit: `bcf58542adcc6b893063325545fbd093f450b106`
  - Files: `src/config.ts`
  - Fixer summary: Replaced the backtracking regex `/\/+$/` in `src/config.ts` with a linear `stripTrailingSlashes` helper (and used it for the identical `GITHUB_API_URL` norma...
- **AaKOYE30sHYeWLqgvFXT (`typescript:S8786` at `src/config.ts:164`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/4
  - Commit: `a2264c9ed49975ebd3962da0663432f7f19f29b5`
  - Files: `src/config.ts`
  - Fixer summary: Fixed the super-linear regex at `src/config.ts:164` (and the identical one at line 150): - Replaced `.replace(/\/+$/, "")` with a small `stripTrailingSlashes...
- **AaKOYE37sHYeWLqgvFXU (`typescript:S7737` at `tests/helpers/fake-remote.ts:22`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/5
  - Commit: `42ec73160c72889c164d52df5ae979e664a2dae7`
  - Files: `tests/helpers/fake-remote.ts`
  - Fixer summary: Fixed `typescript:S7737` in `tests/helpers/fake-remote.ts`. **Change:** Replaced the object-literal default parameter (`remote: FakeRemote = { branches: new ...
- **AaKOYE3asHYeWLqgvFXM (`typescript:S8786` at `src/state/steps.ts:57`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/6
  - Commit: `ee3c1e1758d596be645496394ec9b952b1ad0b21`
  - Files: `src/state/steps.ts`
  - Fixer summary: Replaced the backtracking regex `/^-+|-+$/g` in `src/state/steps.ts:57` with linear-time leading/trailing hyphen trimming using index scans, preserving `bran...
- **AaKOYE3osHYeWLqgvFXP (`typescript:S8786` at `src/integrations/sonar.ts:213`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/8
  - Commit: `b3fa16b3471d6f7ba7b1bc8046649d91bf73d698`
  - Files: `src/integrations/sonar.ts`
  - Fixer summary: Fixed `typescript:S8786` in `src/integrations/sonar.ts`. - Replaced the backtracking-prone `/\/+$/` regex in `SonarClient`'s constructor with a linear `strip...
- **AaKOYE3usHYeWLqgvFXQ (`typescript:S8786` at `src/integrations/github.ts:48`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/2
  - Commit: `5ad8b51cc044feed7288c2b5ca28e399d4d81698`
  - Files: `src/integrations/github.ts`
  - Fixer summary: Replaced the backtracking trailing-slash regex `/\/+$/` in `parseGitHubRepo` (`src/integrations/github.ts:48`) with a linear scan that computes the trailing-...
- **AaKOYE3usHYeWLqgvFXR (`typescript:S8786` at `src/integrations/github.ts:141`)**
  - PR: https://github.com/favour123457/nightcrew-sonar/pull/3
  - Commit: `189bb739e7b4500b50a606553c655bbca5ecfcac`
  - Files: `src/integrations/github.ts`
  - Fixer summary: Fixed `typescript:S8786` at `src/integrations/github.ts:141` by replacing the backtracking regex `/\/+$/` used to strip trailing slashes from `apiUrl` with a...

## Rejected and why (1)

- **AaKOYE18sHYeWLqgvFXL (`typescript:S8786` at `src/state/store.ts:67`)** — discarded: quality gate ERROR on PR #7: new_maintainability_rating 4GT1 (ERROR) (closed PR #7, deleted remote branch night-crew/aakoye18shyewlqgvfxl)

## SonarQube quality gate status

- AaKOYE18sHYeWLqgvFXL: branch `night-crew/aakoye18shyewlqgvfxl` — tests passed, quality gate ERROR (discarded)
- AaKOYE30sHYeWLqgvFXS: PR https://github.com/favour123457/nightcrew-sonar/pull/9 — tests passed, quality gate OK (done)
- AaKOYE30sHYeWLqgvFXT: PR https://github.com/favour123457/nightcrew-sonar/pull/4 — tests passed, quality gate OK (done)
- AaKOYE37sHYeWLqgvFXU: PR https://github.com/favour123457/nightcrew-sonar/pull/5 — tests passed, quality gate OK (done)
- AaKOYE3asHYeWLqgvFXM: PR https://github.com/favour123457/nightcrew-sonar/pull/6 — tests passed, quality gate OK (done)
- AaKOYE3osHYeWLqgvFXP: PR https://github.com/favour123457/nightcrew-sonar/pull/8 — tests passed, quality gate OK (done)
- AaKOYE3usHYeWLqgvFXQ: PR https://github.com/favour123457/nightcrew-sonar/pull/2 — tests passed, quality gate OK (done)
- AaKOYE3usHYeWLqgvFXR: PR https://github.com/favour123457/nightcrew-sonar/pull/3 — tests passed, quality gate OK (done)

## Stop and resume events (8)

```
15:34:20 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE3usHYeWLqgvFXQ
02:24:25 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE3usHYeWLqgvFXR
02:25:34 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE30sHYeWLqgvFXT
02:29:22 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE37sHYeWLqgvFXU
02:33:27 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE3asHYeWLqgvFXM
02:34:57 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE18sHYeWLqgvFXL
02:36:53 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE3osHYeWLqgvFXP
02:38:01 [Gatekeeper] picked up again from step 4 of 6 for AaKOYE30sHYeWLqgvFXS
```

## Needs you (1)

- discarded: **AaKOYE18sHYeWLqgvFXL (`typescript:S8786` at `src/state/store.ts:67`)** — quality gate ERROR on PR #7: new_maintainability_rating 4GT1 (ERROR) (closed PR #7, deleted remote branch night-crew/aakoye18shyewlqgvfxl)

## Honest notes

No failures or anomalies recorded.
