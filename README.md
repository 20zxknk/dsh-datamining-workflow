---
description: "Normative six-stage data-mining workflow for DeepSeek Harness: a Skill, hard-gated state machine, dedicated preset and per-step guard."
---
# DSH Data Mining Workflow

English | [中文](README.zh.md)

## Summary

A normative six-stage data-mining workflow for **DeepSeek Harness (`0.3.0-rc.4` or compatible)**. The workflow plugin gives the Agent a real Skill, a persistent state machine with acceptance checks, a dedicated preset and a per-step stage boundary. The Agent performs EDA, preparation, training and evaluation through its shell tools; the plugin governs the process and its evidence.

```text
@datamining-flow/dm-entry   installable DSH bundle
├─ /dm-start                initialize state and hand work to the Agent
└─ preset 规范化数据挖掘      dedicated model-facing capabilities
   ├─ persona               workflow behavior
   ├─ dm-workflow           init, status, submit_stage
   ├─ skill-filesystem      bundles dm-workflow/SKILL.md
   ├─ tool-skill            skill
   ├─ tool-pwsh/tool-bash   foreground shell for real computation
   └─ dm-stage-guard        agent/pre-step boundary notice
```

The `data-mining` preset exposes only these model tools on Windows:

```text
skill, pwsh, dm_init_project, dm_submit_stage, dm_get_status
```

Other platforms use `bash` in place of `pwsh`. The preset does not mount web search, file editing, Todo, Subagent, Workflow, Plugin Manager or Computer Use tools.

## Packages

| Package | Kind | Role |
|---|---|---|
| `@datamining-flow/dm-entry` | DSH bundle | `/dm-start` command, dedicated preset, bundled Skill and locales |
| `@datamining-flow/dm-workflow` | Host plugin | six-stage state machine, artifact validation and three tools |
| `@datamining-flow/dm-stage-guard` | Host plugin | read-only `agent/pre-step` context boundary |

The three packages are workspace members. They are not yet published on npm; install from a source checkout as described below.

## Workflow

State lives in `<workspace>/.dm-workflow/state.json`; artifacts live in `<workspace>/.dm-workflow/artifacts/`.

```text
goal → eda → preparation → modeling → evaluation → delivery → completed
```

| Stage | Artifact | Hard acceptance checks |
|---|---|---|
| `goal` | `01_goal.json` | objective, problem type, target column, primary metric and success criteria are legal |
| `eda` | `02_eda.json` | dataset exists inside the workspace; row/column counts; per-column missing rates `0..1`; types and leakage candidates recorded |
| `preparation` | `03_preparation.json` | train/validation sizes, features and recipe; real output file; leakage checks; `fitOnTrainOnly=true` |
| `modeling` | `04_modeling.json` | validation strategy and `folds>=2`; baseline plus distinct candidates; comparable scores; best is not worse than baseline; `testSetUsedForTuning=false` |
| `evaluation` | `05_evaluation.json` | held-out test rows and primary score; baseline comparison; model consistency; leakage/overfitting checks; limitations |
| `delivery` | `06_delivery.json` | real non-empty report, model file, reproducible script, all referenced artifacts exist; summary and reproduction steps |

`dm_submit_stage` reads the fixed artifact and validates its fields in code. It accepts only the current stage and advances the state atomically after every check passes. Missing or invalid artifacts, illegal values, skipped or repeated stages, absolute paths, parent traversal and escaping symlinks return structured errors.

```json
{
  "ok": false,
  "error": {
    "code": "MISSING_ARTIFACT",
    "message": "Required stage artifact does not exist.",
    "details": {
      "stage": "eda",
      "artifactPath": ".dm-workflow/artifacts/02_eda.json"
    }
  }
}
```

Primary codes: `PROJECT_NOT_INITIALIZED`, `ALREADY_INITIALIZED`, `INVALID_STAGE`, `STAGE_SKIPPED`, `STAGE_ALREADY_ACCEPTED`, `MISSING_ARTIFACT`, `ARTIFACT_INVALID_JSON`, `VALIDATION_FAILED`, `ARTIFACT_PATH_INVALID`, `INVALID_WORKSPACE`.

## Model instructions

Prompts are layered with their responsible components:

- **Persona** (`packages/dm-entry/cordis.patch.yml`): act as a normative data-mining Agent; load the Skill, read authoritative status, handle only the current stage, never skip or fabricate results, and finish only after delivery is accepted.
- **`/dm-start` follow-up** (`packages/dm-entry/index.js`): initialize or read the project, then send a real user follow-up that loads `dm-workflow`, reads status, runs real computation and submits the current artifact.
- **Skill** (`packages/dm-entry/skills/dm-workflow/SKILL.md`): six-stage responsibilities, required checks, metric direction and bounds, leakage controls, baseline comparison, validation and review standards.
- **Guard** (`packages/dm-stage-guard`): on each new model step, append the current stage, artifact, required fields and only allowed `dm_submit_stage` call. This is advisory context, not a sandbox.

## Install from source

Requirements: a DeepSeek Harness profile and the repository's package dependencies.

```sh
git clone https://github.com/20zxknk/dsh-datamining-workflow.git
cd dsh-datamining-workflow
pnpm install --ignore-scripts
pnpm test
```

In DSH, open **Plugins → Add plugin** and install the local directory `packages/dm-entry` from the clone. The profile must resolve the two workspace dependencies `@datamining-flow/dm-workflow` and `@datamining-flow/dm-stage-guard` from the same workspace, or from packages you publish/install separately.

## Use

1. Create a new session and choose mode **规范化数据挖掘** (`data-mining`).
2. Enter `/dm-start <optional project title>` or describe a real data-mining task.
3. The Agent loads `dm-workflow`, checks `dm_get_status`, works on the current stage using the shell and submits the artifact with `dm_submit_stage`.

`/dm-start` is a global command so it can initialize state before a model turn. The three workflow tools are scoped to the `data-mining` preset; use the command with that mode.

## Known limitations

- **Workspace default.** The optional `workspace` parameter defaults to the Host process working directory, which may differ from the Agent session workspace. Prefer `/dm-start` (it resolves the session workspace and passes it explicitly) or pass the same absolute `workspace` to all three tools.
- **Guard is advisory.** `dm-stage-guard` guides the model; `dm_submit_stage` is the hard gate. The preset's shell retains its normal execution capability.
- **Validation is structural.** Code checks recorded evidence, numeric ranges and referenced files. Honest computation and scientific interpretation remain the Agent's responsibility.
- **DSH compatibility.** Packages target `engines.dsh: ^0.3.0-rc.4`; check compatibility before upgrading.

## Development

```sh
pnpm install --ignore-scripts
pnpm test
```

The offline suite contains 76 tests across state transitions and validation, command/preset composition, and real Cordis waterfall integration. See [docs/DESIGN.md](docs/DESIGN.md) for responsibilities and trust boundaries.

## Diagrams

- [Mode flow](docs/diagrams/mode-flow.png): preset entry, `/dm-start`, Agent loop, real work, hard acceptance, retry and next-stage loop.
- [Module map](docs/diagrams/module-map.png): install bundle, preset-scoped plugins, host runtime and persisted workspace state.
- [Stage contract](docs/diagrams/stage-contract.png): `order = 1…6`, with each stage's inputs, hard acceptance checks and output artifact side by side.

Editable Mermaid sources and SVGs live in [docs/diagrams](docs/diagrams/).

## License

[MIT](LICENSE)
