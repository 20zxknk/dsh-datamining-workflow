# 职责边界与信任模型

## 为什么不用 UI 承担流程规范

旧原型把五阶段按钮、模型提示词、工件结果与展示集中在一个 Client 插件中，容易让前端成为实际编排者。本分支在模型侧建立权限与证据边界，原生 DSH Conversation/Tool UI 负责展示。

```text
用户
  │ /dm-start 或自然语言
  ▼
dm-entry 命令 ──初始化/读取──► dm-workflow engine ◄──校验工件── 工作区 .dm-workflow/
  │ agent.followup
  ▼
DSH Agent Preset: data-mining
  ├─ persona / skill（规范：模型应该怎样做）
  ├─ dm-stage-guard（agent/pre-step：本步现在只应做什么）
  ├─ pwsh/bash（真实计算能力：实际完成 Python/统计/训练）
  └─ dm-workflow tools（准入：是否允许把这一阶段记为 accepted）
                         │
                         ├─ 不合格：结构化错误，状态不推进
                         └─ 合格：写 state.json，下一阶段才有准入资格
```

## 四道防线

| 层 | 载体 | 能保证什么 | 不能替代什么 |
|---|---|---|---|
| 流程知识 | `SKILL.md` | 告诉模型六个阶段各检查什么、如何记录证据、如何解释结果 | 自然语言本身不是强制，模型可能误解或遗漏 |
| 模型步骤导航 | `dm-stage-guard` on `agent/pre-step` | 每步把当前阶段/工件/唯一推进调用重新放到上下文；真实运行中阻止了模型发出越级探针 | 不是安全沙箱，不直接改变工具执行结果 |
| 硬状态门禁 | `dm_submit_stage` + engine | 跳过阶段、缺工件、坏 JSON、非法数值/路径直接拒绝，且不推进状态 | 不能证明模型理解业务，只验证结构与记录的一致性 |
| 专用组合 | `preset-data-mining` | 只暴露 shell、Skill 与三个工作流工具，减少误用无关工具与上下文 | 不是权限沙箱；模型仍可运行当前 shell 能执行的命令 |

## dm-workflow 内部数据流

1. `resolveWorkspace` 规范化默认 `process.cwd()` 或显式工作区。
2. `dm_init_project` 创建 `state.json` 与 artifacts，唯一初始 `currentStage=goal`。
3. `dm_submit_stage` 解析 stage 别名 → 先检查初始化与阶段顺序 → 只读取当前阶段固定工件。
4. JSON 解析后按该阶段 schema 逐字段聚合校验；引用文件路径需在 workspace 内且真实存在。
5. 失败：返回 `{ok:false,error}`，可记录拒绝历史/最后拒绝信息，但阶段状态、`currentStage`、`status` 不前进。
6. 成功：将 stage 标 accepted，记录 checks/metrics/artifact/time，原子写回；下一阶段标 `in_progress`，delivery 后标 `completed`。
7. `dm_get_status` 与 guard 只读。guard 用 `getGuardSnapshot` 得到裁剪后的安全视图片段；不读取/展示无关状态。

## Preset 工具隔离的事实

Preset 声明直接列出本模式的插件；Web Host 的 shipped 工具行由各 preset 自己挂载，基础层并不是对每个模型无条件暴露。实际运行新会话时，原生 transcript 出现 `skill` 加载、`dm_get_status`、`dm_submit_stage` 与 shell 工具，没有出现标准模式中的 `web_search`、文件编辑、Subagent 等工具调用。原生 UI 顶栏显示“规范化数据挖掘”。

`dm-entry` 的 `/dm-start` 是全局命令，因为用户可能在初始化之前尚未进入专用模式。没有挂载 `dm-workflow` 的其他 preset 可以执行该命令创建 state，但模型没有三个工具，不能完成准入推进；要得到完整能力需要选择 `data-mining` Preset，或在其他 preset 中显式组合这些包。

## 错误与恢复策略

- **重复初始化**：绝不覆盖已有项目；返回当前阶段/状态。
- **跳步**：返回 `STAGE_SKIPPED`，列出 expected/requested/allowedActions；无文件读取副作用。
- **历史阶段重提**：返回明确的已接受/顺序错误，不修改历史。
- **当前阶段工件缺失/坏 JSON/路径越界**：结构化错误；历史阶段状态与 currentStage 保持。
- **字段非法**：一次返回多个 `{field,code,message}`，模型修工件重试；不提供绕过参数。
- **状态损坏**：工具返回诊断；不猜测缺失字段，不默默重写。guard 只显示诊断。
- **executor/宿主异常**：guard fail-open 为诊断消息；核心工具 handler 捕获后返回错误 JSON，保持正常 Agent 回路。

## 真实执行与结果声明

状态机不运行训练也不生成指标。实际 EDA、预处理、模型拟合、交叉验证、测试评分由 Agent 使用 `pwsh`/`bash` 运行 Python 或其它本机命令得到，再写入工件。工具校验字段、范围、方向和引用文件；它们确认“记录与工件符合门禁”，不代替科学审查。Skill 明确要求报告局限、测试集仅最终使用、数据泄漏复核和真实证据，不得编造。
