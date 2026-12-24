# Architecture

## Files

- `index.js` registers the five tools and the push guard on the plugin context. It also adapts DSH's native subagent runtime to the service: provider `spawn`, `agentOptions: { provider: 'connector', model: reviewer }`, prompt as a single text block, cwd set to the repository root. The activation is awaited, then disposed.
- `src/service.js` owns the state machine and persistence.
- `src/git.js` contains read-only Git queries, content fingerprinting, bounded diff collection, and synchronous active-run detection for the guard.
- `src/prompts.js` holds the English planner, reviewer, and publisher prompts.
- `src/parse.js` extracts fenced or embedded JSON and normalizes plan/review results; malformed results are never interpreted as approval.
- `src/tools.js` defines tool schemas, display/call labels, rendered model results, and the direct-push matcher.

## State machine

```
planning ──success──> awaiting_execution ──review──> reviewing ──approved──> approved
   │                         ▲                          │                        │
   └──failure──> failed     └────changes_requested─────┘                        │
                                              │                                  ▼
                                              └── DSH fixes and re-reviews   publishing
                                                                                 │
                                            approved <──unverified/failed───────┤
                                                                                 ▼
                                                                              published
```

`invalid` review rounds (malformed JSON or reviewer edits) return to the prior state with no approval. A run counts as active for the push guard in every state except `published`, `cancelled`, and `failed`. At most one active run may exist per repository; start also requires a clean worktree and no in-progress Git operation.

Saved fields include the task, reviewer, repo root, Git directory, base commit, branch, plan, rounds, current approval, last error, and verified publish record. Each JSON file is written to a uniquely named temporary file and renamed into place.

## Approval fingerprint

Changed paths are the union of `git diff --name-only --no-renames -z <base>` and `git ls-files --others --exclude-standard -z`. Paths are sorted bytewise. The hash includes:

- a version tag and the base commit;
- for each path: the path, entry type (missing/symlink/regular/other), executable bit where applicable, and SHA-256 of file content or symlink target.

Because it hashes worktree content and never the index or `HEAD`, staging or committing the same approved tree leaves the fingerprint unchanged. Renames are disabled for path enumeration, so a rename cannot depend on Git's rename detection heuristics. Ignored generated files do not participate. The diff shown to a reviewer is separately capped at 48,000 characters; the reviewer can inspect the actual repository for what was truncated.

## Publishing verification

Before calling the publisher, `publish` checks: approved status, matching fingerprint, same branch, and at least one remote. The publisher prompt forbids source edits and asks the external agent to commit remaining changes and push (setting upstream when absent). After the publisher returns, the plugin requires:

1. same content fingerprint as the approved one;
2. `git status --porcelain` empty;
3. an upstream for the current branch;
4. `git ls-remote <remote> refs/heads/<remoteBranch>` returns local `HEAD`.

Any failure keeps the state `approved` (the approval remains valid) unless the publisher changed approved content, in which case approval is removed and the state returns to `awaiting_execution`. Only all four checks yield `published`.

## Push guard

The guard observes tool calls with common shell names and tests their arguments for a `git ... push` command. Only then does it synchronously resolve the session repository's Git directory and scan run JSON files for an active state. A blocked call returns a reason naming the run and the two valid exits: `cross_review_publish` or `cross_review_cancel`. This is a workflow guard, not a security sandbox.

## Testing seams

`CrossReviewService` takes an `invoke` function, clock, id generator, and timeout limits, so tests exercise real Git repositories and a bare remote without calling external agents. `index.js` supplies the live adapter. Tool definitions are plain objects and can be inspected without the DSH runtime.
