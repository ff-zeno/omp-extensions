# agy-subagents

Run whole-task Gemini 4 Hydrogen, Neon, and Carbon workers through the Antigravity CLI (`agy`) from an Oh My Pi session.

This is not a model proxy.
The supported route is headless `agy`: the parent starts a job with `agy_start`, optionally follows up with `agy_send`, and collects the result with `agy_wait` or an aside message.
Each worker is an unmodified `agy` process that runs the full assignment with its own tools.

Workers run only on Linux, inside bubblewrap.
If `bwrap` is missing, `agy_start` refuses.

## Requirements

- OMP 19.2.1 or newer
- Linux with `bwrap` 0.9+
- The `agy` CLI on `PATH`

macOS and Windows are not supported for workers.

Turn Google data use off in Antigravity settings before using this plugin.
See section 6 of the [Antigravity Terms](https://antigravity.google/terms/).

## Install

```
/marketplace add ff-zeno/omp-extensions
/marketplace install agy-subagents@omp-extensions
```

CLI:

```
omp plugin marketplace add ff-zeno/omp-extensions
omp plugin install agy-subagents@omp-extensions
```

Restart the session after installing.

## Tools

Available only on the main agent, and never from `eval`, the tool bridge, or workpool:

| Tool | Purpose |
|---|---|
| `agy_start` | Start a sandboxed worker (`hydrogen` / `neon` / `carbon`, effort, `implement` or `review`) |
| `agy_send` | Queue a follow-up turn, reviving an idle conversation if needed |
| `agy_wait` | Block until a named job, or any running job of this session, finishes its current turn |
| `agy_status` | Show state, current tool, tokens, and elapsed time |
| `agy_cancel` | Stop a worker |

`agy_start` with `mode: "implement"` is refused while the parent is in plan mode.

Machine limits: 2 concurrent workers and 12 starts per hour.

## Commands

`/agy` lists jobs.

`/agy watch <id>` tails the NDJSON log.

`/agy open <id>` stops the idle worker, holds the conversation lock, and prints `agy --conversation <id>`.

`/agy release <id>` ends the takeover and sends any queued follow-ups.

`/agy cancel <id>` stops the worker.

Opening a headless conversation interactively first shows agy's one-time folder-trust prompt; answer it, then the chat works.

Set `AGY_TERMINAL_COMMAND` to open watch and open in a terminal instead of printing the command.
The value is a whitespace-separated argv template with `{title}` and `{command}`.
Those placeholders are replaced after the split, so spaces in the title or command stay one argument.
The plugin does not run a shell.

```
AGY_TERMINAL_COMMAND=my-terminal --title {title} --command {command}
```

When the variable is unset, or the command exits non-zero, `/agy watch` and `/agy open` print the inner command.

## Sandbox

Each worker sees:

- implement jobs: a writable current working directory
- review jobs: the current working directory and its git directories read-only
- read-only `/usr`, `/etc`, and toolchain folders
- its own runtime state under a tmpfs home

It does not see `~/.ssh`, sibling checkouts, or OMP provider keys.

agy `--settings` deny rules do not apply under `--dangerously-skip-permissions`.
The boundary is this bwrap sandbox plus the per-turn git check.

A repository file `.agy-sandbox.json` may add read-only and read-write paths, toolchain folders, devices, sockets, and a command list.
The default profile adds none.
Do not bind a Docker socket or any other root-equivalent handle unless you intend the worker to have that power.

## Secrets

`secrets: true` on `agy_start` is off by default.

When it is on, the plugin runs `AGY_SECRETS_COMMAND` outside the sandbox, in the job's working directory.
That command must print a JSON object of name-to-value pairs (or a JSON array of `{ "key", "value" }` objects).
The plugin keeps only names declared in that repository's `secretspec.toml`.
Those values can reach Google through tool output.

```
AGY_SECRETS_COMMAND=my-secrets-export --format json
```

The value is a whitespace-separated argv. The plugin does not run a shell.

If `secrets: true` is set and `AGY_SECRETS_COMMAND` is unset, `agy_start` refuses.

## Brief

Every assignment is prefixed with `brief.md` from this plugin.
A local overlay at `.agy-brief.overlay.md` or `~/.config/agy-subagents/brief.overlay.md` is appended when present.

## Quota

The plugin writes `usage.json` under `$XDG_STATE_HOME/agy-subagents` (default `~/.local/state/agy-subagents`).

`agy -p /usage` reports shared pools as remaining percent, not per-family.
The plugin passes effort only through the model slug (`gemini-4-<family>-<effort>`), not `--effort`.

## Uninstall

```
/marketplace uninstall agy-subagents@omp-extensions
```
