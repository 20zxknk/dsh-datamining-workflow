# DSH Data Mining Workflow · 规范化六阶段数据挖掘

A normative six-stage data-mining workflow for **DeepSeek Harness (DSH)**. It gives the Agent a real workflow Skill, a persistent state machine with hard acceptance checks, a dedicated preset, and a per-step stage boundary guard.

> 中文为主，代码、包名、工具名保持原文。

## Why this project

普通“数据挖掘工作台”很容易变成一套独立应用：点击按钮、前端拼提示词、直接展示答案。这个项目把职责放回 Agent 运行时：

- **Skill**：告诉模型规范是什么。
- **Plugin + Tools**：由代码维护状态、检查工件并决定是否允许推进。
- **Preset**：只给数据挖掘需要的模型能力。
- **`agent/pre-step` Guard**：每一步重新告诉模型当前阶段边界。
- **Command**：`/dm-start` 把初始化状态和任务交给 Agent。

实际计算由 Agent 在专用模式中使用 `pwsh`/`bash` 运行 Python、统计与机器学习代码完成；工作流插件负责规范、证据与准入门禁。

## Components

```text
@datamining-flow/dm-entry  （唯一用户安装的 DSH Bundle）
├─ /dm-start 全局 Host Command
│  ├─ 从 DSH WorkingDirectoryService 读取会话工作区
│  ├─ 调 dm-workflow 引擎创建/读取 .dm-workflow/state.json
│  └─ agent.followup(createUserMessage(...)) 把工作交给 Agent
│
└─ preset-data-mining  （独立 Agent Preset：规范化数据挖掘）
   ├─ persona                 固定角色与行为约束
   ├─ skill-filesystem        仅扫描本包 skills/ 的 Skill 提供器
   ├─ tool-skill              模型工具：skill
   ├─ tool-pwsh/tool-bash     模型工具：当前平台前台 shell
   ├─ dm-workflow             模型工具：状态机与验收
   │  ├─ dm_init_project
   │  ├─ dm_submit_stage
   │  └─ dm_get_status
   └─ dm-stage-guard          agent/pre-step 动态阶段边界（不是模型工具）

@datamining-flow/dm-entry/skills/dm-workflow/
├─ SKILL.md                    真实流程规范、字段、验收与复核要求
└─ references/
   ├─ stage-checklists.md      六阶段检查清单
   └─ artifact-examples.md     工件 JSON 形状示例（虚构示意）

@datamining-flow/dm-workflow   （纯 Host 插件，被 Preset 作用域加载）
├─ engine.js                   状态机、校验、路径安全、原子存储、guard snapshot
└─ index.js                    注册三个工具

@datamining-flow/dm-stage-guard （纯 Host 插件，被 Preset 作用域加载）
└─ index.js                    agent/pre-step waterfall 上下文通知
```

Windows 上 Preset 暴露的模型工具为：

```text
skill, pwsh, dm_init_project, dm_submit_stage, dm_get_status
```

其他平台用 `bash` 替换 `pwsh`。没有挂载网页、文件编辑、Todo、Subagent、Workflow、Plugin Manager、Computer Use 或后台任务控制工具。

## Six-stage workflow

状态固定保存在 `<workspace>/.dm-workflow/state.json`，工件保存在 `<workspace>/.dm-workflow/artifacts/`。

```text
goal → eda → preparation → modeling → evaluation → delivery → completed
```

| Stage | 工件 | 核心检查 |
|---|---|---|
| `goal` 业务与目标定义 | `01_goal.json` | 目标、预测单位/时点、问题类型、目标列、主指标、成功门槛、范围与泄漏边界 |
| `eda` 数据探查 | `02_eda.json` | 数据文件真实存在；行列数；目标列；逐列缺失率 `0..1`；类型/列结构；泄漏候选；类别平衡等 |
| `preparation` 清洗与特征工程 | `03_preparation.json` | 训练/验证样本量；特征与配方；真实输出文件；非空泄漏检查；`fitOnTrainOnly=true` |
| `modeling` 建模与交叉验证 | `04_modeling.json` | 验证策略与 `folds>=2`；基线与不同候选；同指标比较；方向与范围合法；最优不劣于基线；`testSetUsedForTuning=false` |
| `evaluation` 评估与复核 | `05_evaluation.json` | 最终测试行数与主指标；基线比较；模型一致；泄漏/过拟合复核；局限；`testSetUsedForTuning=false` |
| `delivery` 交付 | `06_delivery.json` | 非空报告、模型文件、可复现脚本、全部引用工件真实存在且位于工作区、摘要与复现说明 |

`dm_submit_stage` 读取固定工件并逐字段聚合错误，不相信模型在工具参数里自报的指标。只有全部通过才把当前阶段标为 `accepted` 并原子推进到下一阶段。缺工件、坏 JSON、非法数值、跳步、回退、完成后重复提交、绝对路径、`..` 与符号链接逃逸均返回结构化错误。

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

主要错误码：`PROJECT_NOT_INITIALIZED`、`ALREADY_INITIALIZED`、`INVALID_STAGE`、`STAGE_SKIPPED`、`STAGE_ALREADY_ACCEPTED`、`MISSING_ARTIFACT`、`ARTIFACT_INVALID_JSON`、`VALIDATION_FAILED`、`ARTIFACT_PATH_INVALID`、`INVALID_WORKSPACE`。

## Agent prompts and boundaries

提示词分层保存在代码与 Skill 中，而不是一个巨型系统提示词。

1. **Persona**（`packages/dm-entry/cordis.patch.yml`）：规范数据挖掘 Agent；先加载 Skill、读权威状态；一次只处理当前阶段；禁止跳步、回退、伪造结果或手改状态；只有 delivery accepted 且 completed 才可宣布完成。
2. **`/dm-start` follow-up**（`packages/dm-entry/index.js`）：初始化/读取项目后生成真实用户 follow-up，要求 `skill(dm-workflow)`、`dm_get_status`、仅处理当前阶段，使用当前平台 shell 真实计算，工件齐备后 `dm_submit_stage(stage=当前阶段)`；失败只修当前阶段并重试。
3. **Skill**（`packages/dm-entry/skills/dm-workflow/SKILL.md`）：六阶段规范与逐项验收标准、指标合法范围与方向、数据泄漏/基线/验证策略/复核/交付要求。
4. **工具说明**（`packages/dm-workflow/index.js`）：三个工具及参数的中文说明。
5. **Guard**（`packages/dm-stage-guard/index.js`）：每个新模型步骤由 `agent/pre-step` 追加“当前阶段边界”通知，动态列出当前工件、必需字段、唯一允许的推进调用和失败处理；上限 1200 字符、标题做凭据样式脱敏。它是软引导；硬阻断在 `dm_submit_stage`。

更完整的职责与信任边界见 [docs/DESIGN.md](docs/DESIGN.md)。

## Install from source

Requirements: Node.js ESM environment, DeepSeek Harness `0.3.0-rc.4` or compatible newer `0.3.x`. All three packages are workspace members in this repository. They are not yet published on npm; local-directory installation works from a clone.

```sh
git clone https://github.com/20zxknk/dsh-datamining-workflow.git
cd dsh-datamining-workflow
pnpm install --ignore-scripts
pnpm test
```

The bundle directory is `packages/dm-entry`. In DSH Plugin Manager choose **Plugins → Add plugin → local directory** and install that directory from your clone. The profile must resolve the two workspace dependencies `@datamining-flow/dm-workflow` and `@datamining-flow/dm-stage-guard`. Link them from the same workspace or pack/install all three packages for standalone installation.

After installing the bundle and activating it:

1. Create a new session.
2. Choose mode **规范化数据挖掘 / data-mining**.
3. Enter `/dm-start <optional project title>` or describe a real data-mining task.

`/dm-start` is a global Host command. It initializes or reads the workflow state and sends a real model-visible follow-up. Other presets do not expose the three workflow tools, so use this command with the `data-mining` preset for a complete workflow.

## Development

```sh
pnpm install --ignore-scripts
pnpm test
```

The test suite contains 76 offline tests with no external services:

| Script | Coverage |
|---|---|
| `scripts/test-dm-workflow.mjs` | state machine, all six stages, required/typed/in-range fields, skip/rollback, missing/bad artifacts, path traversal/symlinks, atomic persistence, history bounds, tool registration |
| `scripts/test-dm-entry.mjs` | manifest/preset composition, minimal tool set, `/dm-start` initialization/idempotence, follow-up creation, errors, real-engine integration |
| `scripts/test-dm-stage-guard.mjs` | real Cordis fiber registration/disposal, `agent/pre-step` waterfall, read-only state access, redaction, bounds, fail-open, engine integration |

Directory layout:

```text
packages/dm-entry       installable bundle: command, preset, skill, locale, icon, docs
packages/dm-workflow    state machine and tools
packages/dm-stage-guard pre-step guard
docs/DESIGN.md          responsibilities and trust boundaries
scripts/test-*.mjs      offline tests
```

## Known limitations

- **Workspace default:** `dm_init_project`, `dm_get_status` and `dm_submit_stage` accept optional `workspace`. When omitted, the engine currently uses `process.cwd()` of the DSH Host process. This may differ from the Agent session working directory. Prefer `/dm-start` (which resolves the session workspace and tells the model to pass it explicitly) or always pass the same absolute `workspace` to all three tools. A future release should resolve the Agent's session workspace inside the tool runtime.
- **Guard is advisory:** `dm-stage-guard` guides model behavior; it is not a sandbox. Hard state transitions are enforced only by `dm_submit_stage`. The shell exposed by the preset retains its normal execution capability.
- **Structural checks are not scientific proof:** field validation confirms required records, legal values and existing files. The Agent and its report remain responsible for honest computation, valid study design and cautious interpretation.
- **DSH is evolving:** packages target `engines.dsh: ^0.3.0-rc.4`. Verify compatibility before upgrading DSH.
- **Command and preset bundle:** `/dm-start` is available globally, while the three workflow tools are scoped to the `data-mining` preset. Use them together.

## License

MIT. See [LICENSE](LICENSE).
