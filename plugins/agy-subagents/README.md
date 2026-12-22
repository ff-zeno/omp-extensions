# agy-subagents

Run whole-task Gemini Helium, Gemini 4 Neon, and Gemini 4 Carbon workers through the Antigravity CLI (`agy`) from an Oh My Pi session.

This is not a model proxy.
On OMP with the subagent execution API, Gemini workers run through `task` and appear in OMP's native subagent list. The plugin does not register standalone worker tools on these builds.
Each worker is an unmodified `agy` process that runs the full assignment with its own tools.

Workers run in agy's own sandbox (`--sandbox` plus a per-job `--settings` file), so the plugin needs no extra sandbox tool.
It is tested on Linux. macOS should work through the same agy sandbox but is not yet tested; Windows is untested.

## Requirements

- OMP 19.2.1 or newer
- The `agy` CLI on `PATH`, with sandbox support
- Linux: unprivileged user namespaces (the same requirement agy's terminal sandbox has)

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

## Asking for a worker

With Jev, ask for Neon, Helium or Carbon by name. For example, “Have Neon, Helium and Carbon each write one haiku.” The parent sends one `task` batch. OMP shows each worker's progress and returns the results to the parent. Use `/agy` for manual job controls.

## Standalone tools on stock OMP

On stock OMP without the subagent execution API, the parent uses the following tools instead:

| You say | The parent calls |
|---|---|
| "Get Neon to review `src/parser.ts`" | `agy_start` with `model: "neon"`, `mode: "review"`, `effort: "medium"` |
| "Have Helium fix the failing test, low effort" | `agy_start` with `model: "helium"`, `mode: "implement"`, `effort: "low"` |
| "Ask Carbon at high whether this design holds" | `agy_start` with `model: "carbon"`, `mode: "review"`, `effort: "high"` |

`implement` lets the worker edit files in its folder; `review` cannot edit.
Effort defaults to `medium` when you name none.
The folder defaults to the session's current folder.
The parent then collects the result with `agy_wait` and can send follow-ups with `agy_send`.

Available only on the main agent, and never from `eval`, the tool bridge, or workpool:

| Tool | Purpose |
|---|---|
| `agy_start` | Start a sandboxed worker (`helium` / `neon` / `carbon`, effort, `implement` or `review`) |
| `agy_send` | Queue a follow-up turn, reviving an idle conversation if needed |
| `agy_wait` | Block until a named job, or any running job of this session, finishes its current turn |
| `agy_status` | Show state, current tool, tokens, and elapsed time |
| `agy_cancel` | Stop a worker |

`agy_start` with `mode: "implement"` is refused while the parent is in plan mode.

The plugin sets no limit on concurrent workers, starts per hour, or active turn duration by default.
Antigravity’s own quota and rate limits still apply.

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

Each worker is `agy --sandbox` with `enableTerminalSandbox` and `toolPermission: "proceed-in-sandbox"`.
The plugin never passes `--dangerously-skip-permissions`.
Default mode is used for implement jobs; review jobs add `--mode plan`.

The boundary is honest, not complete isolation:

- **Shell** is confined by agy's sandbox.
- **File tools** (`read_file` / `write_file`) are limited by generated deny rules, not by the terminal mounts. At each start the plugin walks from `$HOME` down to the job folder and denies every sibling entry (including dotfiles). Nothing inside the job folder is denied this way. If the job folder is outside `$HOME`, every `$HOME` entry is denied. Files outside `$HOME`, such as `/etc`, stay readable.
- **Review jobs** also deny `write_file(*)`.
- **Network** is open by default (`read_url(*)`). A repository can narrow that (see below).
- **Command deny** includes `git push`, `git commit`, `git -C`, `git reset`, `git rebase`, `git checkout`, `git branch`, `git tag`, `rm -rf`, and `sudo`. `command(git commit)` does not catch `git -C . commit`; that is why `command(git -C)` is listed separately.
- Worker output, including any secrets you inject, **goes to Google**.

A per-job cache under the plugin state dir is writable (`XDG_CACHE_HOME` and `npm_config_cache`) so tools like npm can store metadata.

A repository file `.agy-sandbox.json` may add:

- `allow`: extra `read_file`/`write_file` allows (a path, or a full agy rule). Applied only where no generated deny covers them; **deny wins**.
- `deny`: extra agy deny rules (for example `command(docker)`).
- `network`: a list of domains instead of `*` (`["registry.npmjs.org"]`), or `"*"` for all domains.

The default profile adds none.

The per-turn git changed-files check still runs after each turn.

## Secrets on stock OMP

Native `task` jobs do not request secret injection.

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
The plugin passes effort only through the model slug (`gemini-helium-<effort>`, `gemini-4-neon-<effort>`, `gemini-4-carbon-<effort>`), not `--effort`.

## Uninstall

```
/marketplace uninstall agy-subagents@omp-extensions
```
