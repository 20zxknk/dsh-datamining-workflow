---
description: "面向 DeepSeek Harness 的六阶段规范化数据挖掘工作流：Skill、硬验收状态机、专用模式和逐步守卫。"
---
# DSH 规范化数据挖掘工作流

[English](README.md) | 中文

## 概述

面向 **DeepSeek Harness（`0.3.0-rc.4` 或兼容版本）** 的六阶段规范化数据挖掘工作流。插件为 Agent 提供真实 Skill、带验收门禁的持久化状态机、专用模式和每步阶段边界。Agent 用 Shell 工具真实完成 EDA、预处理、训练和评估；插件负责流程与证据的准入。

```text
@datamining-flow/dm-entry   可安装的 DSH Bundle
├─ /dm-start                初始化状态，把任务交给 Agent
└─ Preset「规范化数据挖掘」   专用模型能力
   ├─ persona               流程行为约束
   ├─ dm-workflow           初始化、查询状态、提交阶段
   ├─ skill-filesystem      提供本包内的 dm-workflow/SKILL.md
   ├─ tool-skill            工具 skill
   ├─ tool-pwsh/tool-bash   前台 Shell，执行真实计算
   └─ dm-stage-guard        agent/pre-step 阶段边界通知
```

Windows 上 `data-mining` 模式只暴露以下模型工具：

```text
skill, pwsh, dm_init_project, dm_submit_stage, dm_get_status
```

其他平台用 `bash` 替代 `pwsh`。该模式未挂载网页搜索、文件编辑、Todo、Subagent、Workflow、Plugin Manager 或 Computer Use 工具。

## 包组成

| 包 | 类型 | 职责 |
|---|---|---|
| `@datamining-flow/dm-entry` | DSH Bundle | `/dm-start` 命令、专用 Preset、随包 Skill 与双语资源 |
| `@datamining-flow/dm-workflow` | Host 插件 | 六阶段状态机、工件校验与三个工具 |
| `@datamining-flow/dm-stage-guard` | Host 插件 | 每步只读的 `agent/pre-step` 阶段边界 |

三个包均为工作区成员，尚未发布到 npm；当前按下方源码方式安装。

## 工作流

状态位于 `<workspace>/.dm-workflow/state.json`，工件位于 `<workspace>/.dm-workflow/artifacts/`。

```text
goal → eda → preparation → modeling → evaluation → delivery → completed
```

| 阶段 | 工件 | 硬验收要点 |
|---|---|---|
| `goal` | `01_goal.json` | 目标、问题类型、目标列、主指标、成功门槛合法 |
| `eda` | `02_eda.json` | 数据文件位于工作区内；行列数；逐列缺失率 `0..1`；类型与泄漏候选 |
| `preparation` | `03_preparation.json` | 训练/验证规模、特征与配方；真实输出文件；泄漏检查；`fitOnTrainOnly=true` |
| `modeling` | `04_modeling.json` | 验证策略、`folds>=2`；基线与不同候选；同指标可比；最优不劣于基线；`testSetUsedForTuning=false` |
| `evaluation` | `05_evaluation.json` | 最终测试规模与主指标；基线比较；模型一致；泄漏/过拟合复核；局限 |
| `delivery` | `06_delivery.json` | 真实非空报告、模型、复现脚本及全部引用工件存在；摘要与复现步骤 |

`dm_submit_stage` 直接读取固定工件并在代码里校验字段。它只接受当前阶段，全部检查通过后才原子推进。缺工件、坏 JSON、非法数值、跳步或重复提交、绝对路径、父目录穿越与符号链接逃逸均返回结构化错误。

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

## 模型指令

提示按职责拆成四层：

- **Persona**（`packages/dm-entry/cordis.patch.yml`）：规范数据挖掘 Agent；先加载 Skill、读权威状态、只处理当前阶段、不跳步不编造；delivery 被接受且 completed 后才结束。
- **`/dm-start` follow-up**（`packages/dm-entry/index.js`）：初始化或读取项目，再发送真实用户 follow-up，要求加载 `dm-workflow`、查询状态、执行真实计算并提交当前工件。
- **Skill**（`packages/dm-entry/skills/dm-workflow/SKILL.md`）：六阶段职责、必查维度、指标方向与合法范围、防泄漏、基线对比、验证与复核标准。
- **Guard**（`packages/dm-stage-guard`）：每个新模型步骤追加当前阶段、工件、必填字段和唯一允许的 `dm_submit_stage`。它是软引导，不是沙箱。

## 从源码安装

要求：可用的 DeepSeek Harness Profile 以及本仓库依赖。

```sh
git clone https://github.com/20zxknk/dsh-datamining-workflow.git
cd dsh-datamining-workflow
pnpm install --ignore-scripts
pnpm test
```

在 DSH 中打开 **插件 → 添加插件**，安装克隆目录下的 `packages/dm-entry`。Profile 需要能从同一工作区（或另行发布安装的包）解析两个依赖：`@datamining-flow/dm-workflow`、`@datamining-flow/dm-stage-guard`。

## 使用

1. 新建会话，选择模式 **规范化数据挖掘**（`data-mining`）。
2. 输入 `/dm-start <可选项目标题>`，或直接描述真实的数据挖掘任务。
3. Agent 加载 `dm-workflow`、调用 `dm_get_status`，用 Shell 处理当前阶段，再调用 `dm_submit_stage` 提交工件。

`/dm-start` 是全局命令，可在模型回合前初始化状态；三个流程工具只在 `data-mining` 模式内提供，完整流程需配合该模式使用。

## 已知限制

- **工作区默认值。** 可选参数 `workspace` 省略时使用 Host 进程工作目录，可能与 Agent 会话工作区不同。建议用 `/dm-start`（它解析会话工作区并显式传给模型），或给三个工具始终传同一个绝对 `workspace`。
- **Guard 是软引导。** `dm-stage-guard` 指导模型；`dm_submit_stage` 才是硬门禁。模式内的 Shell 保留其正常执行能力。
- **校验是结构性的。** 代码检查记录的字段、数值范围和引用文件；真实计算与科学解读仍由 Agent 负责。
- **DSH 版本。** 包声明 `engines.dsh: ^0.3.0-rc.4`，升级 DSH 前先核对兼容性。

## 开发

```sh
pnpm install --ignore-scripts
pnpm test
```

离线套件共 76 项测试，覆盖状态推进与字段校验、命令/Preset 组合、真实 Cordis waterfall 集成。职责与信任边界见 [docs/DESIGN.md](docs/DESIGN.md)。

## 图示

- [模式流程图](docs/diagrams/mode-flow.png)：入口、`/dm-start`、Agent Loop、真实计算、硬验收、失败重试与下一阶段闭环。
- [模式模块图](docs/diagrams/module-map.png)：安装 Bundle、Preset 作用域插件、Host 运行时与工作区持久化状态。
- [六阶段契约图](docs/diagrams/stage-contract.png)：横向对照 `order = 1…6` 每个阶段的输入、硬验收标准和输出工件。

可编辑的 Mermaid 源文件和 SVG 位于 [docs/diagrams](docs/diagrams/)。

## 许可证

[MIT](LICENSE)
