# 六阶段验收清单

本清单用于 Agent 落盘前逐项核对。所有“通过”都必须有真实工具输出、文件或计算支撑；引擎验收才是最终判定。

## 通用门禁

- [ ] 本回合已先调用 `dm_get_status`；提交的阶段严格等于 `currentStage`，使用 canonical id。
- [ ] 只写当前阶段规定的工件；没有编辑 `.dm-workflow/state.json`、跳步或伪造成功响应。
- [ ] 工件是 UTF-8 JSON 对象，可被严格解析；数值是有限数，布尔字段是 `true`/`false`，不是字符串。
- [ ] 数据、脚本、模型、报告路径均为工作区相对路径；已核对实际存在、可读、不是目录、不越界。
- [ ] 返回 `ok: false` 时已按错误码修复当前阶段并重新提交，没有预先推进后续阶段。
- [ ] `delivery` 成功后重新确认权威状态为 `completed: true`；未达业务门槛已如实说明。

## 1. `goal` → `.dm-workflow/artifacts/01_goal.json`

- [ ] `objective` 非空，说明业务决策、预测单位（一行是什么）、预测时点、标签/目标定义、范围和使用者。
- [ ] `problemType` 只能是 `classification`、`regression`、`clustering`，与真实目标相符。
- [ ] 分类/回归的 `targetColumn` 是真实非空列名；聚类的 `targetColumn` 按契约可为空，没有虚构标签。
- [ ] `primaryMetric` 是规范名称，量纲、方向与任务匹配，后续阶段可原样复制。
- [ ] `successCriteria` 非空，包含可接受门槛与评估口径；不是看到分数后倒推的阈值。
- [ ] 已排除未来信息、事后结果、ID 派生标签和代理目标；没有用分类指标评价聚类。

## 2. `eda` → `.dm-workflow/artifacts/02_eda.json`

- [ ] 用真实脚本遍历全部行、全部列，保留了画像输出，不是只查看 `head()`。
- [ ] `datasetPath` 是真实原始数据的工作区相对路径；`rowCount` 为至少 2 的整数、`columnCount` 为正整数，与实际数据一致。
- [ ] `targetColumn` 与 `goal` 一致；聚类允许为空。
- [ ] `missingRate` 为对象，覆盖每个源列（含 0），每项是 0 到 1 的有限数，分母为实际行数。
- [ ] `dtypes` 或 `columns` 记录列类型/角色；`leakageCandidates` 是字符串数组（可为空）。
- [ ] 已检查并记录类型/schema、缺失模式与机制、重复、分布/离群、类别平衡、时间/分组结构、目标与 ID 泄漏；`classBalance` 按任务填写或说明不适用。
- [ ] 泄漏候选在后续阶段有明确处理，风险高到推翻标签有效性时先回到目标定义。

## 3. `preparation` → `.dm-workflow/artifacts/03_preparation.json`

- [ ] 切分先于拟合；训练、验证/交叉验证与最终测试互不重叠，最终测试有正数行，时间/分组场景按结构切分。
- [ ] imputer、编码器、缩放器、异常阈值、特征选择、监督编码与重采样只在训练部分拟合；交叉验证逐折重拟合。
- [ ] 记录每列缺失策略、异常处理、编码、缩放、特征构造和列/行删除理由；实际执行与记录一致。
- [ ] `targetColumn` 是非空字符串，监督任务与 `goal` 一致，聚类使用显式无监督标记而非真实标签；`featureCount >= 1`，`trainRows >= 1`，`validationRows >= 1`，`rowCount >= 2` 且 `rowCount >= trainRows + validationRows`，为测试留有真实行。
- [ ] `missingStrategy`、`encoding` 为非空字符串或非空数组，`scaling` 为非空字符串/数组/对象；`featureEngineering` 是数组；`leakageChecks` 是非空数组，列明已执行核对，且至少一条明确声明预处理/拟合只在训练部分或训练折进行。
- [ ] `fitOnTrainOnly` 为布尔 `true`，且确实没有全量拟合或目标编码泄漏。
- [ ] `outputDatasetPath` 指向真实存在的处理后文件；实际特征数、样本数、标签与输出复核一致。

## 4. `modeling` → `.dm-workflow/artifacts/04_modeling.json`

- [ ] `validationStrategy` 非空并说明实际划分、分层/分组、随机种子与汇总方式；`folds` 是整数且至少为 2。
- [ ] 先真实运行 `baselineModel`，再运行至少一个不同的 `candidateModels`；名称可区分并在 `summary` 保留配置。
- [ ] 全部模型在同一验证划分、预处理口径、种子和主指标上比较；分数不来自最终测试或训练集。
- [ ] `primaryMetric` 与 `goal` 完全一致；`baselineScore`、`bestScore` 合法有限；按方向 `bestScore` 不劣于 `baselineScore`；若 `bestModel` 就是基线，则两者相等。
- [ ] `comparison` 至少两项，每项含有限 `score` 与一致的 `metric`，至少包括基线及 `bestModel`；`bestModel` 是真实最优者，可为基线。
- [ ] `trainRows`、`validationRows` 为正整数并与实际验证样本一致。
- [ ] `testSetUsedForTuning` 为布尔 `false`；验证阶段没有接触最终测试标签来调参。

## 5. `evaluation` → `.dm-workflow/artifacts/05_evaluation.json`

- [ ] 只在冻结模型后对未触碰的最终测试做一次正式评估；基线与最优模型在同一测试行、同一指标上评分。
- [ ] `testMetrics` 是以既定 `primaryMetric` 规范名称为键的对象，对应值是合法有限数值（如 `{"f1": 0.68}`），不是固定键 `primaryMetric`；`baselineTestScore` 是顶层同一测试口径的真实数值，且主指标测试分数按方向不劣于它。
- [ ] `testRows` 为正整数，与实际测试产物一致；`bestModel` 与 `modeling` 工件完全一致。
- [ ] `baselineComparison` 非空，包含真实差值/优劣方向、门槛是否达成；增益为零或未达门槛如实给出，测试劣于基线的异常不得用伪报通过。
- [ ] 已完成相应任务复核：指标与基线、错误案例/混淆或残差或簇稳定性、区间/波动、公平性/漂移/业务代价的适用性、过拟合与局限。
- [ ] `limitations` 是非空字符串数组，列出实际限制；`leakageChecked`、`overfittingReviewed` 只有在完成真实审计后才为 `true`。
- [ ] `testSetUsedForTuning` 为布尔 `false`。泄漏、切分、拟合范围、错误指标或测试污染会推翻结论时，未将无效结果作为有效交付；已定位根因阶段并按技能的回退规则重做。

## 6. `delivery` → `.dm-workflow/artifacts/06_delivery.json`

- [ ] `reportPath` 指向真实可读报告，正文至少 200 个非空白字符；业务目标、数据与预处理、验证、基线/候选表、最终测试、复核、局限、模型/结果卡、复现步骤、下一步齐全。
- [ ] `summary` 非空并概括目标、最优模型、主分数、基线增益、门槛是否达成及主要限制。
- [ ] `reproducibility` 非空，包含可复现所需环境、种子/切分、配置、命令、入口、产物和预期输出，而非空泛承诺。
- [ ] `artifacts` 是非空相对路径字符串数组，逐项为工作区内真实存在且可读的文件；必须包含 `reportPath` 报告本身、真实已训练模型文件和可复现脚本文件（报告之外分别满足模型/脚本判据），不含 `state.json`。
- [ ] 报告、摘要和工件与已接受结果一致，没有虚构指标、路径、图表、模型或成功；敏感凭据未进入交付物。
- [ ] 已调用 `dm_submit_stage({ stage: "delivery" })` 且成功；只有权威状态 `completed: true` 才宣布流程完成。

## 分数合法性速查

| 检查 | 合法 | 不合法示例 |
|---|---|---|
| 分类比率（accuracy、F1 等） | `0.823`、`0`、`1` | `82.3`（当要求 0..1 的比率）、`NaN`、`"0.82"` |
| 回归误差（MAE/RMSE/MSE/MAPE） | `0`、`12.6` | `-0.1`、`Infinity` |
| R² | `0.64`、`0`、`-0.37` | 把 `-0.37` 截成 `0`；写 `> 1` 或字符串 `"−0.37"` |
| 交叉验证折数 | `2`、`5`、`10` | `1`、`2.5`、`"5"` |
| 比较方向 | RMSE：基线 `12.0` → 最优 `10.5`；Accuracy：基线 `0.70` → 最优 `0.81` | RMSE 把 `14.0` 当更优；候选更差却称最优；最优是基线但两分数不等 |
