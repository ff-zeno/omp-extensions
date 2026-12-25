# Patching OMP for Jev subagent routing

This plugin routes eligible subagent spawns through Jev, which can pick a model and a thinking level for each child.
Stock OMP's `before_subagent_spawn` hook only lets an extension return `model`, `block`, and `note`.
It cannot set a thinking level, it hands the handler no cancellation signal, it ignores an explicit opt-out, and it drops routed backups from the child's retry chain.
This patch extends that hook into "subagent routing API v2" and wires the extra fields through task, eval, and workpool spawns.
Upstream merged the base hook in PR #12907 (https://github.com/can1357/oh-my-pi/pull/12907); this patch is the delta on top of it.

The patch file is `subagent-routing-v<version>.patch` next to this document.
It is the complete diff against the matching upstream release tag.
Keep it free of Rust changes: they force every install to compile the native addon instead of using the published one.

## Every OMP update is a rebase

`omp update` overwrites the patched binary with a stock release.
For a harness update, leave the current patched binary installed and set `OMP_VERSION` to the new release:

```
OMP_VERSION=<new> OMP_BIN="$HOME/.local/bin/omp" core/install-omp.sh
```

The installer fetches that tag, applies the bundled patch, tests it, and builds before it atomically replaces the binary.
Without `OMP_VERSION`, it targets the installed version.
Run the installer through the host's heavy-command wrapper.
Do not start new sessions until the install checks pass.
If the patch conflicts or a test fails, it stops before touching the installed binary and prints the next step.
If it stops on a conflict, rebase by hand as described below, regenerate the patch, then rerun the script.

Every installation backs up the stock binary it replaced to `$XDG_STATE_HOME/omp-harness/omp-stock-<version>` (default `~/.local/state/omp-harness/`).
To roll back, stop OMP, copy that file over the `omp` on `PATH`, and restart OMP.

## Re-creating the patch on a new version

Run every command below from the same working directory (the repository root), so relative clone paths and the absolute patch path agree.
Set the version numbers and the paths once:

```sh
CORE="$PWD/omp/public/omp-extensions/plugins/intelligent-auto-agents/core"
OLD=19.8.11
NEW=19.8.14
CLONE="$PWD/.tmp/oh-my-pi-v$NEW"
```

1. Clone the new tag into `$CLONE`:
   `git clone --filter=blob:none --branch "v$NEW" --single-branch https://github.com/can1357/oh-my-pi.git "$CLONE"`
2. Apply the current patch, addressed by its absolute path so it resolves the same regardless of the clone:
   `git -C "$CLONE" apply --3way "$CORE/subagent-routing-v$OLD.patch"`
   If the clone is a partial clone and `--3way` reports "repository lacks the necessary blob", run `git -C "$CLONE" fetch --refetch` to materialize the preimage blobs and rerun.
3. Resolve each conflict by keeping both the upstream change and this patch's field or hook, since the patch mostly adds new fields next to upstream's new fields.
   The base hook's extension-api hunks are the ones that need judgment; compare against the previous `subagent-routing-v$OLD.patch` postimage.
4. Install the clone's dependencies before running anything:
   `bun --cwd="$CLONE" install --frozen-lockfile`
5. Supply the native addon; the tests import it and a build stamped for another release fails to load.
   If the patch touches Rust crates, check `cargo nextest --version` from the clone and always run `bun --cwd="$CLONE" run build:native`.
   Otherwise use the published addon; npm checks its integrity. Replace `linux-x64` with your platform:
   `(cd "$(mktemp -d)" && npm pack "@oh-my-pi/pi-natives-linux-x64@$NEW" && tar xzf ./*.tgz && cp package/*.node "$CLONE/packages/natives/native/")`
   Build with `bun --cwd="$CLONE" run build:native` only when npm has no addon for the version.
6. Run the test files the patch touches, from the coding-agent package (the installer derives this list from the patch's `+++ b/` lines):
   `bun --cwd="$CLONE/packages/coding-agent" test test/extensions-runner.test.ts test/task/structured-subagent.test.ts test/task/wire-schema.test.ts test/task/workpool.test.ts`
7. Stage the whole tree, then regenerate the patch from the staged diff:
   `git -C "$CLONE" add -A`
   `git -C "$CLONE" diff --cached --binary > "$CORE/subagent-routing-v$NEW.patch"`
   `--binary` is harmless while no patched file is binary; keep it so a future hunk that touches one still lands in the patch.
   Then remove the old patch file.
8. Update the plugin `README.md` `## Requirements` line to the new OMP version.

## What each changed file does

### docs/extensions.md

Adds five lines under the `before_subagent_spawn` entry describing API v2: routed backups stay in the child retry chain, model and effort locks, the `routing: "off"` opt-out, the task-only `solutionSpace` field, and fail-closed invalid returns.
Adds one line saying the `<task-result>` envelope names the model, effort, and fallback.

### packages/coding-agent/CHANGELOG.md

Two `[Unreleased]` bullets: one for the hook extension, one for the `<task-result>` model attributes.

### packages/coding-agent/src/extensibility/extensions/types.ts

Exports `SUBAGENT_ROUTING_API_VERSION = 2` as the compatibility seam the plugin checks at build time.
The marker stays at 2: `solutionSpace` is an optional, additive event field that changes no routing semantics, so the seam contract the plugin gates on is unchanged.
Adds to `BeforeSubagentSpawnEvent`: `assignment`, `context?`, `solutionSpace?`, `thinkingLevel?`, `modelLocked`, `effortLocked`, and `signal?`.
The baseline model patterns are the existing `patterns` field; the event carries no separate `model` copy.
Adds `thinkingLevel?` to `BeforeSubagentSpawnEventResult`.

### packages/coding-agent/src/extensibility/extensions/runner.ts

When dispatching `before_subagent_spawn`, clones the event with the handler's `signal` so a router can abort.
Accumulates `thinkingLevel` from handler results instead of overwriting on the last model result.
Passes a failure mapper so a thrown handler surfaces as a blocked spawn with a reason.

### packages/coding-agent/src/index.ts

Re-exports `SUBAGENT_ROUTING_API_VERSION` and `getSupportedEfforts` from the package entry so a compiled binary exposes them to local extension files.

### packages/coding-agent/src/task/structured-subagent.ts

Adds `routing?: "auto" | "off"` to `StructuredSubagentRequest`.
Adds `resolveRoutingModel` (resolves a returned pattern list to a concrete model or throws a preflight error) and `validateRoutingThinkingLevel` (rejects an unknown or unsupported level).
Rewrites `applySpawnHook` to track `modelLocked`/`effortLocked`, pin the resolved model when a thinking level is chosen, keep the routed backup patterns after the resolved primary, honor `routing: "off"`, forward the task's trimmed `solutionSpace` onto the emitted event, and return the rebuilt `nextPolicy`.
When a route replaces or pins the model, it clears `modelInheritsLiveThinkingLevel`, as stock does, so a routed `:level` suffix is not demoted to an inherited parent effort.
Before the routing opt-out or missing-hook return, rejects an assignment containing a `Directive: use` line when `routing: "off"` is set.
The error tells the caller to drop `routing: "off"`.

### packages/coding-agent/src/task/index.ts

Adds `validateRouting` for internal or stale-transcript calls that bypass the wire schema.
Validates `routing` in the batch and single spawn paths, copies it onto spawn items, and forwards it to `runStructuredSubagent`.

### packages/coding-agent/src/task/types.ts

Adds `const routingRule = '"auto" | "off"' as const` and a `"routing?"` field to the task item and task wire schemas and to the `WorkPool` create options.

### packages/coding-agent/src/task/workpool.ts

Adds `routing` to `WorkPoolCreateOptions` and forwards it into `runStructuredSubagent`.

### packages/coding-agent/src/task/executor.ts

Builds the fallback chain by unioning the routed selectors (or inherited chain) with the resolved primary's configured model-key chain, preserving routed backups.

### packages/coding-agent/src/task/result-summary.ts and src/prompts/tools/task-summary.md

Add `model="<provider>/<id>"` (from `resolvedModelIdentity`, else `resolvedModel` without its `:level` suffix), `effort` (from `resolvedThinkingLevel`), and `fallback="true"` (only when `resolvedModelIsFallback`) to the `<task-result>` opening tag; an absent value omits its attribute.
Every delivery path (task return, `wait`, background `async-result` notice, IRC wake relay, restore) renders through `formatTaskResultSummary`, so the plugin's review notes can find the model on each one.
`test/task/result-summary.test.ts` covers present, absent, and fallback attributes.

### packages/coding-agent/src/session/turn-recovery.ts

Consults a subagent's task-specific retry chain (a `subagent:` role hint) before a model-keyed chain for the same primary.
Skips Google AI Ultra in a subagent's fallback walk unless `src/session/ultra-fallback.ts` allows it: monthly use must be behind the calendar and under 80% of the allowance. Unreadable usage keeps it closed.

### packages/coding-agent/src/eval/agent-bridge.ts

Adds `routing` to the eval agent args schema and interface and forwards it into policy resolution.

### packages/coding-agent/src/eval/workpool-bridge.ts

Adds `optionalRouting` (accepts only `"auto"` or `"off"`) and forwards it into policy resolution and pool creation.

### packages/coding-agent/src/eval/js/shared/prelude.txt

Adds `routing` to the allowed-argument lists for the JS `agent()` and `workpool()` helpers.

### packages/coding-agent/src/eval/py/prelude.py

Adds a `routing=None` parameter to the Python `agent()` and `workpool()` helpers and forwards it to the bridge.

### packages/coding-agent/src/task/task-details.ts

Adds `routing?: "auto" | "off"` to `TaskItem` and `TaskParams`.
These types lived in `packages/tui/src/tools/task.ts` until 19.2.0 rebuilt the TUI and moved them here.

### Test files

`test/agent-session-retry-fallback.test.ts`, `test/extensions-runner.test.ts`, `test/issue-2750-subagent-runtime-fallback.test.ts`, `test/task/structured-subagent.test.ts`, `test/task/wire-schema.test.ts`, and `test/task/workpool.test.ts` cover the new hook behavior, the routing schema, and the routed retry chain.

## Carried change: subagent completion estimate in the async job snapshot

The patch also carries one change unrelated to routing, for the `throughput` plugin.
Stock OMP records each running subagent's completion self-estimate (the `task.completionProbe` setting) on its async job, but `ctx.getAsyncJobSnapshot()` does not return it, so extensions cannot show it.

- `packages/coding-agent/src/async/job-manager.ts` adds `taskJobProgressRecord` and `taskJobCompletionPercent`.
- `packages/coding-agent/src/session/agent-session-types.ts` adds optional `completionPercent` to `AsyncJobSnapshotItem`.
- `packages/coding-agent/src/session/async-job-views.ts` fills `completionPercent` for running jobs in `jobSnapshotItem` (in `agent-session.ts` before 18.18).
- `test/agent-session-async-delivery.test.ts` checks that the snapshot returns the job's own estimate when a batch reports several.

The same change is proposed upstream as [can1357/oh-my-pi#15338](https://github.com/can1357/oh-my-pi/pull/15338).
When a release contains it, drop these hunks when rebasing; `throughput` already ignores a missing field.

## Carried change: animated extension tool boxes

The patch also carries one change unrelated to routing, so an extension tool box can show a moving spinner while the tool runs.
Stock OMP's `legacy` look does not set `animated`, and nested `<spinner>` nodes are painted against the live terminal environment, so the transcript's still cadence for non-animated looks does not reach them.

- `packages/tui/src/term/paint.ts` paints children with a stable still environment when the parent context has reduced motion or spinner interval 0, so a nested `<spinner>` follows the look's cadence.
- `packages/coding-agent/src/ui/styles/tools/legacy.ts` marks the `legacy` look `animated` and paints hook output with the live clock only while the tool is running (`term.running`) and motion is on. A settled box forces reduced motion and spinner interval 0, so leftover spinner nodes stay still.
- `test/ui/tools/legacy-spinner.test.ts` checks that a running extension spinner advances with the clock, a settled box does not, and the user's reduce-motion and still-cadence settings stay in force.

On stock OMP a spinner node in an extension box stays still, which is acceptable.

## Dropped change: Google Antigravity stays enabled

2026-11-16: the Antigravity hunk is dropped; the provider stays paused as upstream ships it.
The patch no longer touches `packages/catalog/src/compat/rules/auth/google-antigravity.kdl` or `packages/catalog/src/compat/rules.json`; leave both at upstream on every rebase.

## Folding this patch into stock OMP instead

Upstream may one day accept these changes.
If a future release already contains the API v2 behavior, drop the corresponding hunks and lower this plugin's requirement to stock OMP.
Until then, every install of this plugin on OMP needs the patched build for Jev routing; the bundled agents, skill, and `/auto-agents` command still work on stock OMP with routing disabled.
On a stock build, the plugin also sends an agent-visible session-start warning.

## Dropped change: hashline boundary-echo repair

2026-12-25: the reworded edit rejection in `crates/edit/src/modes/hashline/messages.rs` is dropped, with its fixture and test.
It was the patch's only Rust, so it forced a native build on every install. Leave `crates/` at upstream on every rebase.

## Carried change: whole-task execution

`execute_subagent` (execution API v1) runs on the parent before the child opens a native session.
The executor maps Gemini worker bindings to `agy/` selectors, checks permissions and passes the assignment and effort to the CLI adapter.
A missing adapter, refusal or invalid result fails the task without native fallback.
The SDK also blocks native Google AI Ultra dispatch in subagent sessions, including revived sessions, unless the session is on a retry fallback. Chat keeps its normal bindings.
The installer checks execution API v1, recovery API v1 and routing API v2.
