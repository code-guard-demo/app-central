# app-central

Central reusable GitHub Actions workflow, review rules (`AGENTS.md`), domain skills, deterministic PR comment/merge scripts, and evaluation suite for model-agnostic AI PR reviews across repositories in `code-guard-demo`.

## Architecture

![Org-Wide Architecture](./docs/architecture-overview.png)

> Detailed pipeline diagram: [docs/architecture.drawio.svg](./docs/architecture.drawio.svg) ([editable source](./docs/architecture.drawio)).

```mermaid
flowchart TD
    EV1["PR Event (opened, synchronize, ready_for_review)"] --> GATE
    EV2["@ai-review review / re-review / recheck comment"] --> GATE
    EV3["@ai-review question (PR / inline thread)"] --> REPLY

    subgraph GATE["gate job"]
        G1{"Fork PR?"}
        G1 -- Yes --> GSTOP["Skip at $0 (no secrets on forks)"]
        G1 -- No --> G2{"Code files changed?"}
        G2 -- "No (docs only)" --> GSKIP["Skip CI + Review ($0)"]
        G2 -- Yes --> GOUT["Set has_code=true + touches_db / touches_ui"]
    end

    GOUT --> CI["ci job: run ci_command + upload ci-tail.log"]
    GOUT --> REV
    CI --> REV

    subgraph REV["review job"]
        R1["Pull AGENTS.md + matching skills (db-review / ui-review)"]
        R2["filter-diff.js: strip lockfiles/dist + cap 500 lines"]
        R3{"provider input"}
        R4["Claude (no Bash) -> findings.json"]
        R5["Gemini via npx (no GH_TOKEN) -> findings.json"]
        R6["scripts/post-review.js + evaluateDecision"]
        R1 --> R2 --> R3
        R3 -- claude --> R4 --> R6
        R3 -- gemini --> R5 --> R6
    end

    R6 --> D1["AUTO_MERGE: confidence > 80%, clean CI -> squash merge (silent if clean; follow-up comment if resolving BLOCK)"]
    R6 --> D2["ESCALATE: <= 80%, truncated, or WARNING -> tag @org/reviewer-oncall or @org/db-admins"]
    R6 --> D3["BLOCK: CI failed or BLOCKER -> post inline diff comments + sticky summary (preserved on fix)"]

    subgraph REPLY["reply job"]
        P1{"Collaborator + no bot loop?"}
        P1 -- No --> PSKIP["Skip ($0)"]
        P1 -- Yes --> P2["Checkout PR head + central rules -> Claude/Gemini -> post thread/PR reply"]
    end
```

1. **`gate`**: Skips fork PRs and doc-only PRs (`*.md`, `*.txt`, `*.rst`, `docs/`, `LICENSE`) at $0 LLM spend. Accepts both `pull_request` events and manual `@ai-review review` / `@ai-review re-review` / `@ai-review recheck` PR comments from allowed collaborators. Detects `touches_db` and `touches_ui` via path regexes.
2. **`ci`**: Runs the caller's `ci_command` (e.g., `npm run lint && npm test`), captures the last 200 log lines as artifact `ci-log` (`ci-tail.log`), and passes the status (`success` / `failure`) into `review`.
3. **`review` (Read-Only)**: Downloads central rules (`AGENTS.md`) + optional repo-local `.code-guard/rules.md`, selects matching skills (`db-review` / `ui-review`), scans added lines for hardcoded secrets, pre-annotates `[L<line>]` numbers, chunks or bounds the diff (`scripts/filter-diff.js`), runs `claude`, `gemini`, or `gateway` (`single` | `tiered` | `dual`) in read-only mode, and uploads `findings.json` as an artifact.
4. **`post-and-merge` (Isolated Write Gate)**: Checks out only `app-central` scripts (zero untrusted PR code, zero LLM calls), optionally mints a short-lived GitHub App installation token (`scripts/github-app-token.js`), and runs `scripts/post-review.js` to enforce the 3-tier decision gate and emit `decision-telemetry.json`:
   - **`AUTO_MERGE`**: `CI` is not failed, zero `BLOCKER` or `WARNING` findings, diff was not truncated, and `confidence > score_threshold` (default `80%`, including clean DB/UI PRs). Squashes & merges silently (`0` comments) when clean on first push; when resolving a previously `BLOCK`/`ESCALATE` PR, leaves the original inline comments and `BLOCK` report intact and posts a new follow-up `AUTO_MERGE` resolution comment.
   - **`ESCALATE`**: No `BLOCKER`s, but uncertain (`truncated` caps confidence at `50%`, `WARNING` at `75%`, or raw `confidence <= 80%`). Leaves the PR open, posts findings, and tags `@org/reviewer-oncall` (or `@org/db-admins` when `touches_db == true`).
   - **`BLOCK`**: Secret scanner hit (`$0` LLM spend), `CI` failed, or at least one `BLOCKER` finding exists. Posts deduplicated inline review comments inside changed diff hunks (kept permanently for auditability) and updates the `<!-- ai-review -->` summary.
5. **`reply`**: Responds in-thread (`pull_request_review_comment` or `issue_comment` on a PR) when `@ai-review` is asked a question by a repository collaborator (`admin` / `write`) outside bot loops (re-review commands route to `gate → ci → review` instead).

## Repository Layout

```text
app-central/
├── .github/workflows/
│   ├── reusable-review.yml                 # Central reusable workflow (workflow_call)
│   └── eval-gate.yml                       # PR regression gate on rules, skills, and scripts
├── AGENTS.md                               # Universal rules + strict JSON output contract
├── CLAUDE.md                               # Pointer to AGENTS.md
├── GEMINI.md                               # Pointer to AGENTS.md
├── skills/
│   ├── db-review/SKILL.md                  # SQL migrations, locking, index coverage, N+1
│   └── ui-review/SKILL.md                  # Component state, accessibility, error handling
├── scripts/
│   ├── filter-diff.js                      # Secret scanner, [L<num>] annotator, chunking/bounds
│   ├── lib.js                              # Parser, diff line mapper, decision & consensus engine
│   ├── post-review.js                      # Inline comments, sticky summary, auto-merge, telemetry
│   ├── gateway-review.js                   # OIDC / Bearer Org AI Gateway client
│   ├── github-app-token.js                 # Zero-dep RS256 JWT GitHub App installation token helper
│   ├── calibrate.js                        # Empirical AUTO_MERGE revert-rate threshold calibrator
│   └── test/                               # Unit tests (36 tests via node --test)
└── eval/
    ├── cases.json                          # 10-case benchmark (8 seeded bugs + 2 clean diffs)
    ├── score.js                            # Precision / Recall / F1 / cost scorer
    └── run-eval.js                         # Live Claude vs Gemini ablation + CI regression runner
```

## Caller Setup

In any target application repository (`.github/workflows/ai-review.yml`):

```yaml
name: AI PR Review

on:
  pull_request:
    types: [opened, synchronize, ready_for_review]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: write
  pull-requests: write
  issues: write

jobs:
  ai-review:
    uses: code-guard-demo/app-central/.github/workflows/reusable-review.yml@v1.4
    with:
      provider: "claude" # "claude" | "gemini"
      central_ref: "v1.4"
      ci_command: "npm run lint && npm test"
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
      SKILLS_REPO_TOKEN: ${{ secrets.SKILLS_REPO_TOKEN }}
```

### Inputs & Secrets

| Input | Default | Purpose |
|---|---|---|
| `provider` | `"claude"` | LLM provider (`"claude"`, `"gemini"`, or `"gateway"`) |
| `review_mode` | `"single"` | Strategy (`"single"`, `"tiered"`, or `"dual"`) |
| `central_ref` | `"main"` | Tag/ref of `app-central` used to fetch rules, skills, and scripts |
| `model` | `""` | Optional model override |
| `ci_command` | `""` | Stage-1 command to run before review (empty skips CI) |
| `node_version` | `"20"` | Node.js version for `ci` and `post-review.js` |
| `db_paths` | `^(db\|migrations)/\|\.sql$\|/models/\|/repositories/` | Regex triggering `db-review` skill and DB escalation routing |
| `ui_paths` | `^src/(components\|pages)/\|\.(tsx\|jsx\|vue)$` | Regex triggering `ui-review` skill |
| `db_escalation` | `"@org/db-admins"` | Tag mentioned when DB changes trigger escalation |
| `simulate_fork` | `false` | Test flag to exercise the fork skip policy |
| `max_diff_lines` | `500` | Max non-ignored diff lines per chunk/review sent to the LLM |
| `chunk_large_diffs` | `true` | Split diffs above `max_diff_lines` into per-file/hunk chunks |
| `max_chunks` | `4` | Maximum chunks reviewed before capping/escalating as truncated |
| `auto_merge` | `true` | Auto-merge via squash when `effectiveConfidence > score_threshold` |
| `score_threshold` | `80` | Minimum effective confidence (`0–100`) for silent auto-merge |
| `escalation_tag` | `"@org/reviewer-oncall"` | Tag mentioned on non-DB uncertain escalations |
| `allowed_user` | `"aethv"` | Restrict PR reviews and `@ai-review` commands to this GitHub login (empty allows collaborators) |
| `llm_gateway_url` | `""` | Optional Org AI Gateway base URL (LiteLLM / Bedrock / Vertex proxy) |
| `llm_gateway_audience` | `""` | Optional GitHub Actions OIDC audience for the Org AI Gateway |

Secrets: `SKILLS_REPO_TOKEN` (if `app-central` is private and not using App auth), plus `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `LLM_GATEWAY_TOKEN` (optional when OIDC is enabled), and optional `CODE_GUARD_APP_ID` / `CODE_GUARD_APP_PRIVATE_KEY` for GitHub App installation tokens.

## Security & Access Control

- **Privilege separation:** `review` runs with read-only repo/PR permissions (`contents: read`, `pull-requests: read`, `id-token: write`) and uploads `findings.json`; `post-and-merge` holds `contents: write` without checking out untrusted PR code or invoking any LLM.
- **Pre-LLM secret gate:** `filter-diff.js --scan-secrets` catches added credentials before external LLM calls, emitting a masked `BLOCKER` finding at `$0` LLM spend.
- **Fork & collaborator guards:** `gate` skips fork PRs before invoking CI or LLMs (no secrets exposed), and `reply` verifies repository collaborator write/admin permissions plus bot/marker loop guards.
- **Sandboxed agents:** Claude runs with `--disallowedTools "Bash"`; Gemini runs with no `GH_TOKEN`, `GEMINI_CLI_TRUST_WORKSPACE: "true"`, and overwritten `settings` (`telemetry: false`) so PR branches cannot inject CLI config.
- **Pinned actions:** Every external GitHub Action in `reusable-review.yml` and `eval-gate.yml` is pinned by full commit SHA.
- **Untrusted input isolation:** PR titles/comments pass through `env:` variables and `--body-file` / JSON files rather than shell interpolation, and all model output goes through `parseFindings` (marker spoofing stripped, capped at `20` findings) and deterministic `evaluateDecision` caps.

## Tests & Evaluation

Run all unit tests locally (`node` v20+):

```bash
npm test
```

Run the live 10-case provider evaluation benchmark (requires `ANTHROPIC_API_KEY` and `GEMINI_API_KEY`):

```bash
node eval/run-eval.js
```

Latest measured results (workflow run `43616277199`, single run, n=10: 8 seeded bugs and 2 clean diffs, line tolerance of 2):

| Configuration | Precision | Recall | F1 | Avg latency | Avg cost per case |
|---|---:|---:|---:|---:|---:|
| Claude (`claude-sonnet-4-6`) | 80.0% | 100.0% | 88.9% | 3324ms | \$0.00468 |
| Claude without `console.log` rule | 66.7% | 100.0% | 80.0% | 3977ms | \$0.00506 |
| Gemini (`gemini-2.5-flash`) | 66.7% | 100.0% | 80.0% | 5276ms | \$0.00063 |

Both providers caught all 8 seeded bugs; Claude was more precise and faster, Gemini Flash about 7x cheaper per case, and removing one `AGENTS.md` rule measurably cut precision.
