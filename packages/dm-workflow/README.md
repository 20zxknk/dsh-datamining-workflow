# @datamining-flow/dm-workflow

六阶段数据挖掘工作流状态机与三个 DSH 显式工具。包为纯 Node ESM，仅依赖宿主提供的 `@deepseek-ai/dsh-tools`，不依赖旧版 dm-core。

## 被 Preset 直接引用

本包是 Preset 直接引用的插件包，不是独立安装的 bundle：不自带 `cordis.patch.yml`、locale 或图标，也不声明 `dsh.bundle.patch`。Preset 的 `plugins` 列表（或宿主组合配置）直接引用包名 `@datamining-flow/dm-workflow` 即可加载 `name`、`inject = ['tools']` 与 `apply(ctx)`。实际是否载入由入口工程师的 Preset 配置决定；本包不修改 profile，也不执行安装。

## 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `dm_init_project` | `{ workspace?, title? }` | 初始化状态；已存在返回 `ALREADY_INITIALIZED`，不覆盖。 |
| `dm_submit_stage` | `{ stage, workspace? }` | 只接受当前阶段，读取并校验固定工件，成功才推进。 |
| `dm_get_status` | `{ workspace? }` | 只读返回当前阶段、各阶段状态、必填工件/字段、下一动作、校验摘要与历史。 |

`workspace` 省略时使用 `process.cwd()`，允许绝对路径；相对路径按进程工作目录解析。状态文件固定为 `<workspace>/.dm-workflow/state.json`，工件固定为 `<workspace>/.dm-workflow/artifacts/01_goal.json` 至 `06_delivery.json`。写入使用同目录临时文件 + `fsync` + rename。

所有工具返回 JSON 值，不抛裸异常：成功为 `{ ok: true, ... }`，失败为 `{ ok: false, error: { code, message, details?, allowedActions? } }`。错误码包含 `ALREADY_INITIALIZED`、`PROJECT_NOT_INITIALIZED`、`INVALID_STAGE`、`STAGE_ALREADY_ACCEPTED`、`STAGE_SKIPPED`、`OUT_OF_ORDER`、`MISSING_ARTIFACT`、`ARTIFACT_INVALID_JSON`、`ARTIFACT_READ_FAILED`、`VALIDATION_FAILED`、`INVALID_WORKSPACE`、`INVALID_ARGUMENT`、`STATE_INVALID`、`STATE_UNREADABLE`、`STATE_PERSIST_FAILED`、`PATH_OUTSIDE_WORKSPACE`、`INTERNAL_ERROR`。

## 可复用导出

包根再导出 `engine.js` 全部接口：

```js
import {
  initProject, submitStage, getStatus, getGuardSnapshot,
  readState, validateStageArtifact, resolveStage, getNextStage,
  STAGES, STAGE_IDS, STAGE_DEFINITIONS, PROBLEM_TYPES, VALIDATION_RULES,
  normalizeMetricName, getMetricDirection, getMetricRangeViolation, isValidMetricScore,
  WorkflowError, STATE_RELATIVE_PATH, ARTIFACTS_RELATIVE_DIR, HISTORY_LIMIT,
} from '@datamining-flow/dm-workflow';
```

- `async initProject(args = {}, runtime = {})`、`async submitStage(args = {}, runtime = {})`、`async getStatus(args = {}, runtime = {})`：稳定、不抛错的结构化处理函数；`runtime.cwd` 可覆盖默认工作目录。工具 `execute` 直接调用它们。
- `async getGuardSnapshot(workspace = process.cwd())`：只读、不抛错，供 pre-step guard 懒加载。已初始化返回 `{ ok: true, initialized: true, workspace, projectId, title, status, currentStage, nextStage, completed, canonicalStage, stageOrder, stages, nextAction, nextActions }`；未初始化或读取失败返回 `{ ok: false, initialized: false, code, error, nextActions }`。它不创建目录、不写状态。
- `async readState(workspace = process.cwd())`：返回校验后的 state 对象；未初始化返回 `null`；损坏或不可读时抛 `WorkflowError`。需要 fail-open 的调用方优先用 `getGuardSnapshot`。
- `async validateStageArtifact(stage, artifact, context = {})`：返回 `{ valid, stage, errors: [{ field, code, message }], checks, metrics, summary? }`。文件系统阶段传 `context.workspace`（或 `workspaceReal`）；跨阶段规则从 `context.state` 读取已接受阶段抽取的 metrics。
- `STAGES` 是冻结数组，每项 `{ id, order, title, artifact, artifactPath, required }`；`STAGE_IDS` 是 canonical 顺序字符串数组；`STAGE_DEFINITIONS` 以 id 索引。

`initProject` 成功返回 `{ ok: true, created: true, workspace, statePath, artifactsDir, currentStage, status, state }`。重复初始化返回 `{ ok: false, currentStage, status, error: { code: 'ALREADY_INITIALIZED', details: { currentStage, status, workspace }, ... } }`，原状态不覆盖。

`submitStage` 成功返回 `{ ok: true, previousStage, stage, artifactPath, status, currentStage, nextStage, completed, checks, metrics, artifacts, state, summary?, deliveryArtifacts?, reportPath? }`。`artifacts` 是截至当前已接受阶段的工件索引 `[{ stage, artifactPath, submittedAt, acceptedAt }]`；交付成功时另给 `deliveryArtifacts`（交付清单）与 `reportPath`。失败校验返回 `VALIDATION_FAILED` 且 `details = { stage, artifactPath, errors }`，在 state 中记录 `stage.lastFailure`、`state.lastRejection` 和 `history` 的 rejected 记录，但不推进阶段；缺文件、坏 JSON、路径越界不改变状态。`history` 仅保留最近 100 条。

`getStatus` 成功返回 `{ ok: true, workspace, statePath, artifactsDir, schemaVersion, projectId, title, createdAt, updatedAt, completedAt, currentStage, status, nextStage, followingStage, completed, stages, nextAction, nextActions, validationRules, historyCount, history }`。`stages[id]` 含持久化字段及 `artifact`、`artifactExists`、`requiredFields`；进行中时 `nextStage` 为当前待提交阶段，`followingStage` 为其后一阶段，完成后二者均为 `null`。`nextAction` 给出应调用的 `dm_submit_stage` 与阶段，完成后为 `null`。

## 状态与阶段

canonical 顺序：`goal → eda → preparation → modeling → evaluation → delivery → completed`。别名接受数字/数字字符串 1–6（1=goal … 6=delivery）与中文名（目标/目标定义、探索性数据分析/数据探索、数据准备/预处理、建模、评估、交付等）；输出始终是 canonical id。`completed` 不是可提交阶段。

状态顶层字段：`schemaVersion: 1`、`projectId`、`title`、`createdAt`、`updatedAt`、`completedAt`、`currentStage`、`status: 'in_progress' | 'completed'`、`stages`、`history`。每个阶段含 `{ order, title, status: 'pending'|'in_progress'|'accepted', artifactPath, submittedAt, acceptedAt, summary?, metrics?, checks?, lastFailure? }`。校验器会检查持久化状态的类型、阶段一致性、时间戳、工件路径及历史记录，拒绝篡改或不一致的状态。

## 工件校验摘要

所有工件必须是 JSON 对象；允许额外说明字段。字符串必填项拒绝空白，数值拒绝 `NaN`/`Infinity`；同一阶段的所有错误聚合返回。

| 阶段 | 固定工件 | 关键校验 |
|---|---|---|
| 1 `goal` | `01_goal.json` | `objective`、`primaryMetric` 非空字符串；`problemType ∈ classification/regression/clustering`（恰好三值）；`successCriteria` 非空字符串或有限数值；非 clustering 要求 `targetColumn` 非空字符串。 |
| 2 `eda` | `02_eda.json` | `datasetPath` 为相对 workspace 的不越界已存在非空文件；`rowCount` 整数 ≥2、`columnCount` 整数 ≥1；非 clustering 时 `targetColumn` 非空；`missingRate` 非空对象、每项有限且在 [0,1]；`dtypes` 或 `columns` 记录列类型；`leakageCandidates` 字符串数组（可空）；`classBalance` 可选对象。 |
| 3 `preparation` | `03_preparation.json` | `targetColumn` 非空；`featureCount` 整数 ≥1；`trainRows`、`validationRows` 正整数且 `trainRows + validationRows <= rowCount`；`missingStrategy`、`encoding`、`scaling` 非空字符串或非空容器；`featureEngineering` 数组（可空）；`leakageChecks` 非空字符串/对象数组且至少一项声明只在训练折拟合预处理；`fitOnTrainOnly === true`；`outputDatasetPath` 为存在的非空文件。 |
| 4 `modeling` | `04_modeling.json` | `validationStrategy` 非空；`folds` 整数 ≥2；`baselineModel` 非空；`candidateModels` 至少一个非空且包含不同于 baseline 的候选；`primaryMetric` 与 goal 归一化后一致；`baselineScore`/`bestScore` 有限且符合指标范围；`bestModel` 属于 baseline 或候选且出现在 comparison；`comparison` 至少两条 `{model,metric,score}`，包含主指标下的 baseline 与 best 且分数一致；按指标方向 best 不劣于 baseline；`trainRows`/`validationRows` 正整数；`testSetUsedForTuning === false`。 |
| 5 `evaluation` | `05_evaluation.json` | `testMetrics` 为对象且含与主指标匹配的有限合法数值键；顶层 `baselineTestScore` 有限合法；`bestModel` 与 modeling 一致；`baselineComparison` 非空字符串或非空对象；`leakageChecked === true`；`overfittingReviewed === true`；`limitations` 非空字符串数组；`testSetUsedForTuning === false`；`testRows` 正整数；按主指标方向 test 分数不劣于 baseline。 |
| 6 `delivery` | `06_delivery.json` | `reportPath` 为存在、trim 后非空的相对文件；`artifacts` 为相对路径数组，全部存在且真实路径留 workspace 内，至少包含报告本身（规范化后等于 `reportPath`）、一个模型文件、一个脚本文件；禁止引用状态文件；`summary` 非空；`reproducibility` 非空字符串/数组/对象。模型识别：非脚本文件的扩展名 `.pkl/.pickle/.joblib/.model/.onnx/.pt/.pth/.h5/.keras/.bin/.sav/.safetensors/.pmml/.mlmodel/.weights`，或 basename 含 `model`/`模型`，或目录段含独立 `models`/`model`/`模型`；脚本识别：扩展名 `.py/.r/.ipynb/.sh/.ps1/.bat/.cmd/.js/.mjs/.cjs/.jl/.sql/.rb/.pl/.scala/.java`，或 basename 含 `script/train/pipeline/preprocess/prepare/evaluate/evaluation/feature/code/run/脚本/训练/建模/评估`。模型和脚本必须是报告以外的路径。 |

指标方向：名称归一化后含 `loss/error/mae/mse/rmse/mape/smape/rmsle/msle/deviance/brier` 等为 lower-is-better，其余默认 higher-is-better。accuracy/balanced accuracy/f1/precision/recall/sensitivity/specificity/AUC 等比例类指标在 [0,1]；brier 在 [0,1]；r2 ≤1 且允许负值；MSE/RMSE/MAE/MAPE/logloss 等非负；MCC/kappa 类在 [-1,1]；未知有限指标不附加范围假设。`testMetrics` 的 primaryMetric 键名按归一化匹配，额外数值指标也做适用范围检查。

交付路径检查：拒绝绝对路径、盘符路径、UNC/根路径、NUL、`..` 穿越、解析后越出 workspace；`realpath` 后仍必须在 workspace 内。`.dm-workflow` 与 `.dm-workflow/artifacts` 不得是符号链接；报告禁止引用 `.dm-workflow/state.json`。报告正文必须非空；200 字符仅作为建议质量阈值（结果里记录实际字符数），不硬拒绝较短测试报告。

## 测试

在仓库根（`dmflow`）执行：

```powershell
node --test scripts/test-dm-workflow.mjs
# 或
node scripts/test-dm-workflow.mjs
```

测试只使用 `node:test`、`node:assert/strict` 与临时目录，无外部测试框架或真实用户数据；覆盖六阶段推进、每阶段非法样例、别名、跳步/回退/完成后重复、缺文件/坏 JSON/路径穿越/符号链接越界、状态持久化与原子写、history 上限、三工具注册及结构化输出。
