# 六阶段工件形状示例

> **示意数据，不是运行结果。** 下列 JSON 仅展示字段、类型和跨阶段对应关系。示例项目、文件、模型名、行数和所有分数都是虚构的；复制数字或照搬路径会构成伪造。实际工件必须由真实运行产生，固定路径见 `SKILL.md`。

示例假定工作区中真实存在 `data/transactions.csv`，分类目标是 `is_fraud`，主指标为 `f1`，门槛为留出测试 F1 不低于 0.65。实际规范键名与数值范围仍以 `dm_get_status` 的 `validationRules` 为准。

## 1. `.dm-workflow/artifacts/01_goal.json`

```json
{
  "objective": "在交易支付前识别疑似欺诈，以单笔交易为预测单位；输入限于支付前已知的交易金额、渠道、发生小时和是否新客户，目标为支付后核验的二元标签 is_fraud。用于人工复核队列排序，不直接自动拒付。",
  "problemType": "classification",
  "primaryMetric": "f1",
  "targetColumn": "is_fraud",
  "successCriteria": "在同一时间留出测试集上，冻结最优模型的欺诈类 F1 不低于 0.65；同时报告基线 F1、错误类型及业务复核成本。门槛在建模前确定，不随测试结果修改。"
}
```

回归示例将 `problemType` 设为 `regression`，`targetColumn` 设为真实连续目标列，`primaryMetric` 设为 `rmse` 或 `mae` 等低值更优指标，并在 `successCriteria` 写明误差单位与上限。聚类的 `problemType` 为 `clustering`，`targetColumn` 可为空字符串，`primaryMetric` 应选适合无标签分组的内部指标；不得写分类准确率。

## 2. `.dm-workflow/artifacts/02_eda.json`

```json
{
  "datasetPath": "data/transactions.csv",
  "rowCount": 1200,
  "columnCount": 6,
  "targetColumn": "is_fraud",
  "missingRate": {
    "transaction_id": 0,
    "amount": 0.0125,
    "channel": 0.0041666667,
    "hour": 0,
    "is_new_customer": 0,
    "is_fraud": 0
  },
  "dtypes": {
    "transaction_id": "string",
    "amount": "number",
    "channel": "category",
    "hour": "integer",
    "is_new_customer": "boolean",
    "is_fraud": "boolean_label"
  },
  "leakageCandidates": [
    "transaction_id 为唯一标识，仅追溯记录，不进入模型特征。",
    "amount 必须在支付前可得；若实际字段为事后结算金额，应停止使用并回到数据来源核实。"
  ],
  "classBalance": {
    "negative": 1000,
    "positive": 200
  }
}
```

真实 EDA 还应保留重复数、分布/离群、缺失机制、时间与分组结构的实际统计输出。需要写入工件时，只增加引擎接受的补充字段，不要改写上述固定字段。上例 `rowCount` 为至少 2 的整数，`columnCount >= 1`；`leakageCandidates` 可为空数组，但必须是字符串数组。

## 3. `.dm-workflow/artifacts/03_preparation.json`

```json
{
  "targetColumn": "is_fraud",
  "featureCount": 7,
  "trainRows": 720,
  "validationRows": 240,
  "rowCount": 1200,
  "missingStrategy": "数值特征 amount 用训练集拟合的中位数填补并增加缺失指示；类别 channel 用训练集众数填补并保留“缺失”类别。验证与最终测试仅应用训练参数。",
  "encoding": "channel 使用训练集词表拟合的 one-hot；is_new_customer 使用布尔编码；未使用监督型目标编码。",
  "scaling": "仅对 amount、hour 与缺失指示列使用训练集均值和标准差拟合的标准化；树模型候选可按配置免除缩放。",
  "featureEngineering": [
    {"feature": "amount_log", "action": "transform", "formula": "log1p(amount)", "reason": "减轻右偏并保留非负金额"},
    {"feature": "transaction_id", "action": "drop", "reason": "唯一标识，无泛化意义且可能泄漏采集顺序"},
    {"feature": "amount 的 0.01% 与 99.99% 极端值", "action": "audit", "reason": "先核对业务真实性；示意中保留真实极端值，不对测试集估计阈值"}
  ],
  "leakageChecks": [
    "先按时间划分训练 720、验证 240、最终测试 240；同一交易 ID 无跨集合重复。",
    "imputer、encoder、scaler 只拟合训练分片；验证/测试仅 transform。",
    "训练内交叉验证每折重新拟合全部预处理。",
    "删除唯一标识 transaction_id，排除预测时点未知的事后字段；未使用目标编码。"
  ],
  "fitOnTrainOnly": true,
  "outputDatasetPath": "artifacts/prepared_transactions.csv"
}
```

`rowCount` 是处理后实际可用行数，示例中的 240 行最终测试保留在 `artifacts/prepared_transactions.csv` 中且不用于前述拟合。各列清洗规则、异常阈值、删除数量、最终测试标识及切分种子应保存在真实产物和运行记录中；若放进工件，只使用引擎接受的补充字段。

`missingStrategy`、`encoding` 接受非空字符串或非空数组；`scaling` 另可接受非空对象。`featureEngineering` 可含字符串或非空对象，也可为空数组。`leakageChecks` 必须是非空数组，且至少一条明确声明预处理/拟合只在训练部分或训练折进行（示例第二条即满足）。聚类时 `goal.targetColumn` 可为空，但 `preparation.targetColumn` 受校验器要求为非空字符串，应填 `"__unsupervised__"` 一类显式无监督标记，不可当作真实标签或特征。

## 4. `.dm-workflow/artifacts/04_modeling.json`

```json
{
  "validationStrategy": "训练分片内分层 5 折交叉验证，固定随机种子；各折重新拟合预处理并计算欺诈类 F1，取 5 折均值。验证分片只作选模后的独立复核，最终测试未加载标签。",
  "folds": 5,
  "baselineModel": "majority_class",
  "candidateModels": ["logistic_regression"],
  "baselineScore": 0.0,
  "bestScore": 0.71,
  "primaryMetric": "f1",
  "bestModel": "logistic_regression",
  "comparison": [
    {"model": "majority_class", "metric": "f1", "score": 0.0},
    {"model": "logistic_regression", "metric": "f1", "score": 0.71}
  ],
  "testSetUsedForTuning": false,
  "trainRows": 720,
  "validationRows": 240,
  "summary": "示意值。真实工件在此记录候选超参数、每折与平均分数、种子、选模依据；候选均不如基线时选基线。"
}
```

若 `primaryMetric` 是 `rmse` 等低值更优指标，最优分数应小于或等于基线分数，选模与 `baselineComparison` 的方向同步反转。

若验证最优者就是 `baselineModel`，`bestScore` 必须与 `baselineScore` 相等。`bestModel` 必须属于 `baselineModel` 或 `candidateModels`；`comparison` 中基线/最优模型的分数要分别与 `baselineScore`/`bestScore` 相等。

## 5. `.dm-workflow/artifacts/05_evaluation.json`

```json
{
  "testMetrics": {
    "f1": 0.68
  },
  "baselineTestScore": 0.0,
  "bestModel": "logistic_regression",
  "testRows": 240,
  "baselineComparison": "同一 240 行未触碰留出测试集、同一 f1 口径：基线 0.000，冻结最优模型 0.680，增益 0.680。达到预设 0.65 门槛；具体阈值指标、混淆矩阵、区间与业务复核见报告。",
  "limitations": [
    "只有 1200 行且正类 200 行，测试集正类样本有限，F1 的区间估计和少数子群结论不稳定。",
    "数据覆盖一个时间段，未验证跨渠道与跨时期漂移；概率未经校准，不可直接解释为真实欺诈概率。"
  ],
  "leakageChecked": true,
  "overfittingReviewed": true,
  "reportSections": [
    "测试主指标、基线增益与门槛结论",
    "分类混淆矩阵、逐类指标、错误案例和业务代价",
    "置信区间、折间波动、过拟合与公平性/漂移局限"
  ],
  "testSetUsedForTuning": false
}
```

主指标为 `f1`，所以 `testMetrics` 的直接键是 `f1` 且值为真实数值；若主指标是 `accuracy`，则写 `{"accuracy": 0.91}`。真实工件可在同一对象加入本次测试实际计算的辅助数值指标，不得用固定的 `testMetrics.primaryMetric` 替代主指标键。`baselineTestScore` 与 `bestModel` 在顶层。`baselineComparison` 也可用非空对象表达，但其中的数值必须来自真实测试。不得在 `limitations` 留空，也不得把未执行的复核标成 `true`。

校验器还要求最优模型测试主指标按方向不劣于 `baselineTestScore`；若留出测试意外显示冻结模型劣于基线，保留真实诊断并按技能的异常回退规则处理，不可靠改写或挑数通过。`reportSections` 如提供须为数组，条目可为非空字符串或非空对象。

## 6. `.dm-workflow/artifacts/06_delivery.json`

```json
{
  "reportPath": "reports/final_report.md",
  "artifacts": [
    "reports/final_report.md",
    "src/run_pipeline.py",
    "models/final_model.json",
    "results/test_predictions.csv"
  ],
  "summary": "示意交付：冻结 logistic_regression 在同一留出测试集取得 F1 0.680，较多数类基线提高 0.680，达到预设门槛；小样本、时间覆盖和概率未校准是主要限制。真实摘要必须来自本次运行。",
  "reproducibility": {
    "environment": "示意：记录真实操作系统、解释器与库版本",
    "data": "记录实际数据来源、版本/校验和及切分规则",
    "seed": 42,
    "entrypoint": "python src/run_pipeline.py",
    "expected": "记录真实应产出的模型、预测文件、关键指标及容差"
  }
}
```

示例中的四个产物路径均应在真实工作区内存在且可读，报告正文至少 200 个非空白字符。`artifacts` 必须包含 `reportPath` 本身，且另外同时满足模型文件与脚本文件的判据：`models/final_model.json` 是非脚本文件且名称含 `model`，算模型产物；`src/run_pipeline.py` 算脚本；`results/test_predictions.csv` 只是可选附加证据。`.py` 文件即使名称含 `model` 也只算脚本，需另交真实模型文件。`artifacts` 不包含 `.dm-workflow/state.json`；`reproducibility` 的环境、数据、种子、命令与预期值必须替换为实际记录。
