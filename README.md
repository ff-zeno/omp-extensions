# omp-extensions

Oh My Pi marketplace with four plugins.

![How a subagent gets its model and persona: Jev picks the model and effort, session-persona picks the persona, throughput shows the worker tree](docs/overview.png)

| Plugin | What it does | Needs |
|---|---|---|
| `throughput` | TPS sparkline, TTFB, and a tree of worker rows with model, gauge, and token counts. | Stock OMP 18.4.9 or newer |
| `session-persona` | `/persona` or Alt+O cycles the session persona: normal, orchestrate, brute. `/persona <name>`, `/normal`, `/orchestrate`, and `/brute` set one directly. The hotkey is remappable. Subagents inherit a persona from `# Mode:` headers. | Stock OMP 18.4.9 or newer |
| `intelligent-auto-agents` | Subagent router (catalog v9): picks a task type, applies a per-model difficulty-to-effort map, ranks quota-gated pool members per spawn, and suggests a Normal or Brute persona when the parent names none, with a `Directive:` override. Ships `review-frontier-1..3`, `design-master`, `design-second`, `orchestrator`, `plan`, and `git`. | OMP 19.8.14 built with the bundled core patch, and a TypeSafe API key (`/login typesafe`) |
| `agy-subagents` | Run Gemini Helium, Gemini 4 Neon, and Gemini 4 Carbon in the Antigravity CLI sandbox. Patched OMP uses the native task list. Stock OMP uses standalone tools. | OMP 19.2.1 or newer, Linux or macOS, and the `agy` CLI |

Add the catalog, then install the plugins you want:

```
/marketplace add ff-zeno/omp-extensions
/marketplace install throughput@omp-extensions
/marketplace install session-persona@omp-extensions
/marketplace install intelligent-auto-agents@omp-extensions
/marketplace install agy-subagents@omp-extensions
```

CLI equivalent:

```
omp plugin marketplace add ff-zeno/omp-extensions
omp plugin install throughput@omp-extensions
omp plugin install session-persona@omp-extensions
omp plugin install intelligent-auto-agents@omp-extensions
omp plugin install agy-subagents@omp-extensions
```

Restart the session after installing.

## Updating OMP and the core patch

`omp update` installs the stock binary.
Only `intelligent-auto-agents` needs the patched build (Jev subagent routing).
`throughput` can show a completion column when the build's async job snapshot carries `completionPercent`; stock OMP omits that column.
After every `omp update`, rerun `plugins/intelligent-auto-agents/core/install-omp.sh`.
See [PATCHING.md](plugins/intelligent-auto-agents/core/PATCHING.md).

Before installing `intelligent-auto-agents`, follow the setup checklist in [its README](plugins/intelligent-auto-agents/README.md#setup-checklist): patched build, TypeSafe login, `modelRoles` names, and how to verify each step.


If `session-mode` is installed, uninstall it before installing `session-persona`.

`cycle/` is a README, not a plugin.
It explains how to set `cycleOrder` and `modelRoles` in `~/.omp/agent/config.yml` so Ctrl+P walks flash → med → slow1 → slow2 → slow3.

## Development

Requirements: Bun (CI uses the latest release), plus `jq` for the manifest check.
The tests mock the `@oh-my-pi/*` imports, so no `bun install` or OMP checkout is needed.

```
bun test plugins/
bash -n plugins/intelligent-auto-agents/core/install-omp.sh
jq empty .omp-plugin/marketplace.json plugins/*/package.json plugins/intelligent-auto-agents/catalog.json
```

CI runs these checks and gitleaks on every push to `main` and every pull request.
Each plugin README has its own install, verify, and uninstall steps; `intelligent-auto-agents` also documents its core patch in [core/PATCHING.md](plugins/intelligent-auto-agents/core/PATCHING.md).
