# DSH cross-review loop

Connect DeepSeek Harness (DSH) with **Codex** or **Cursor** as an independent planner, reviewer, and final publisher:

1. The external agent reads the repository and returns an implementation plan.
2. DSH implements the plan and verifies it locally.
3. The external agent reviews the real worktree diff and returns `approved` or `changes_requested` with concrete `requiredChange` items.
4. DSH implements every required change and requests another review. The loop repeats until the reviewer approves the current workspace fingerprint.
5. Only after approval **and** an explicit user request to commit, push, or publish, `cross_review_publish` asks the same external agent to commit and push. When the user only asked for a reviewed implementation, stop after approval and report. The plugin verifies that the remote branch points at the approved local commit before reporting success. DSH never runs the publish command.

## Installation

### From GitHub (recommended)

```sh
git clone https://github.com/eason-zh/dsh-cross-review-loop.git ~/dsh-cross-review-loop
```

In DSH open **Plugins → Add plugin** and select the cloned `dsh-cross-review-loop` directory (or enter its absolute path). Enable **Codex / Cursor review loop**, restart DSH, then start a new conversation. On macOS, no build step or `npm install` is required.

Each [GitHub Release](https://github.com/eason-zh/dsh-cross-review-loop/releases) also attaches a Mac-ready zip and an npm-compatible tarball. Extract the zip, then select the extracted `dsh-cross-review-loop` folder from **Add plugin**. The npm package name is `dsh-cross-review-loop`; if it is available in your registry, entering that name in **Add plugin** works too.

## Requirements

- DSH `0.3.0-rc.3` compatible profile.
- The built-in **Agents Anywhere Agent Bridge** enabled, with the chosen `codex` or `cursor` agent installed, enabled, and running. The plugin uses DSH's native `spawn` subagent provider with the bridge's `connector/<agent>` model.
- The chosen external agent must be signed in and trust the target workspace. Cursor may reject a new folder with `Workspace Trust Required: ... is not trusted`; open that folder in Cursor and trust it (or enable the corresponding trust option for its agent), then retry. The plugin reports this hint but never changes an agent's trust settings itself.
- A Git repository with at least one commit, a checked-out branch, and a clean working tree when a run starts.
- At least one configured Git remote before publishing. Authentication must work for the external agent.

## Usage

Install the bundle from **Plugins → Add plugin** (local directory) or ask DSH to install this directory with `plugin_manager`. In chat, ask for the workflow directly, for example:

> 用 Cursor 先出方案，DSH 来实现；让 Cursor 复核，有问题就继续改，通过后再让它提交并推送。

For a review-only workflow, say so explicitly, for example: “Use Codex to plan and review this change; report back after approval and do not commit or push.”

DSH then uses these tools:

| Tool | Purpose |
| --- | --- |
| `cross_review_start` | Starts a run, invokes the chosen external agent in read-only plan mode, and returns the plan. |
| `cross_review_review` | Submits DSH's change summary and verification along with the repository diff; returns the verdict and required changes. |
| `cross_review_publish` | After approval only, asks the external agent to commit and push; verifies clean status, upstream, and remote HEAD. |
| `cross_review_status` | Lists runs or shows one run's plan, rounds, approval validity, errors, and publish result. |
| `cross_review_cancel` | Abandons an unfinished run (not during an active external call). |

State is stored per repository under `.git/dsh-cross-review/runs/`; it is not committed, does not dirty the worktree, and survives plugin restarts. The directory is resolved through `git rev-parse --absolute-git-dir`, so linked worktrees work too.

## Guarantees and boundaries

- **Review binds to content.** A SHA-256 fingerprint covers every file changed relative to the run's base commit (tracked changes and non-ignored untracked files, including deletions, content, and executable bit). It is commit-independent, so committing the approved tree does not invalidate approval. Any later content change does; publishing then refuses until another review passes.
- **Reviewer edits are rejected.** If the reviewer modifies the worktree while planning, reviewing, or publishing, the result is marked invalid and approval is dropped. The plugin does not silently restore those edits.
- **Publish is verified, not taken on trust.** The plugin checks that the worktree still matches the approved fingerprint and is clean, finds the upstream, and compares local `HEAD` with `git ls-remote`. A textual claim of success without a matching remote commit is not published.
- **No direct push inside the managed loop.** Only the external reviewer commits and pushes. While a run is active in the session's repository, DSH's common shell tools are blocked from running a command containing `git push`, with instructions to use `cross_review_publish` (or cancel the run).
- **Not a security sandbox.** The push guard pattern-matches common shell tool arguments; it cannot stop a deliberately obfuscated script or another tool. The external agent is instructed to stay read-only during plan/review, but enforcement is detection plus invalidation. Use normal Git review and branch protections for critical repositories.
- **Costs and limits.** Every plan, review, and publish call starts an external agent child session and may consume Codex/Cursor quota. Default review limit is 8 rounds (maximum 30); an exhausted run can be extended only after the user agrees to continue, by raising `maxRounds` up to 30. A tool call waits up to 10 minutes for plan/review and 15 minutes for publish before cancelling.
- **Local data.** Prompts contain the task, plan, DSH's self-report, and a bounded repository diff (48,000 characters by default). Clearly named secret files are omitted from appended untracked contents, but tracked secrets would still appear in a Git diff. Do not start a run on a repository containing secrets that must not reach the configured external agent.

## Development

No runtime dependencies or build step. Requires Node 22+ for tests and Git on PATH.

```sh
node --test test/service.test.js
```

The suite creates temporary Git repositories (including a bare remote) and uses a scripted agent double to test planning, revision rounds, approval invalidation, reviewer tampering, verified publishing, rollback to `approved` on failed publish, cancellation, and guard matching. It does not consume external-agent quota. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for internals.
