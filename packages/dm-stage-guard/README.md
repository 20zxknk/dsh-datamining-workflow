# @datamining-flow/dm-stage-guard

`dm-stage-guard` 是 data-mining Preset 的可选软约束：每次 Agent 准备进入一个新的模型步骤时，它只读当前 workspace 的工作流状态，并把一段有长度上限的“当前阶段边界”追加到该步骤的上下文消息中。

真正的阻断仍由 `dm-workflow` 的工具代码执行。`dm_submit_stage` 校验工件、拒绝跳步和越序提交；本包只让模型在下一步更早看到正确阶段、当前工件与字段、唯一可用的推进调用以及失败修复要求。它不注册工具、不隐藏其他工具，也不替代结构化校验。

## 安装与挂载

- 包名：`@datamining-flow/dm-stage-guard`
- 版本：`0.1.0`，`private`，纯 ESM，无构建步骤
- 兼容声明：`engines.dsh: "^0.3.0-rc.4"`
- Host 导出：`name` 与 `apply(ctx)`；无默认导出、无 `Config`、无必需服务 `inject`
- 本包不携带 `dsh.bundle.patch`，由 `@datamining-flow/dm-entry` 的 data-mining Preset 在 `plugins` 中直接挂载

Preset 中已有如下行，无需额外配置：

```yaml
- id: dm-stage-guard
  name: '@datamining-flow/dm-stage-guard'
```

`apply(ctx)` 只执行 `ctx.on('agent/pre-step', listener)`。监听器归当前 Cordis fiber 所有，Preset 或插件卸载时由 Cordis 自动清理；本包没有定时器、全局 agent 表、后台任务或每步调用 `agent.inject()` 的循环。

## 实际依赖的 DSH API

以下事实来自本地安装的 DeepSeek Harness `0.3.0-rc.4` 的 `@deepseek-ai/*` 包源码与 README，而不是凭接口名推测。

### `agent/pre-step` waterfall

`dsh-agent/src/runtime-types.ts:339-351` 声明：

```ts
'agent/pre-step'(
  this: Scoped<Agent>,
  payload: {
    agent: Agent
    messages: UserMessage[]
    turn: number
    step: number
    signal: AbortSignal
    modelSelection: Readonly<ModelSelection>
  },
  next: () => Promise<PreStepDecision>,
): Promise<PreStepDecision>
```

`PreStepDecision` 是 `{ kind: 'reject' }` 或 `{ kind: 'enter', messages: UserMessage[], startsRequestSeries?: true }`。

- `dsh-agent/src/dispatch.ts:143-146`：该事件通过 agent scope carrier 做 waterfall 分发。
- `dsh-agent-loop/src/agent.ts:298-308`：循环在每个新步骤调用 waterfall；默认 `next()` 给出 `{ kind: 'enter', messages: ... }`。
- `dsh-agent-loop/src/agent.ts:445-455`：进入步骤后，循环把 `decision.messages` 作为用户消息提交到会话日志，再派生模型请求。
- `dsh-repeat-tool-reminder/src/index.ts:241-244`：已安装包使用同样的 `ctx.on('agent/pre-step', ({ agent, messages }, next) => ... next())` 形态。

因此，本包的监听器先 `await next()`；只有下游决策为 `kind: 'enter'` 且 `messages` 是数组时，才返回：

```js
{ ...decision, messages: [...decision.messages, notice] }
```

这保留 `startsRequestSeries` 和下游其他字段，不修改原决策、原消息或原数组，不调用 `agent.inject()`，也不监听 `system-prompt/assemble`。若下游返回 `reject`，本包不追加任何内容。若下游 `next()` 自身抛错，错误原样传播；本包只兜住自己的读取、导入和格式化失败。

`notice` 是符合 `dsh-llm` `UserMessage` 形状的已冻结普通对象：稳定 UUID、`role: 'user'`、单个 `text` 内容块、来源 `{ kind: 'dm-stage-guard', form: 'notice', summary }`。它与宿主其他上下文生产者一样成为可审计的 `user/message`，随后才进入请求。每个被接纳的新步骤最多追加一条新通知；同一 Agent 步骤内的模型重试不会重跑 `agent/pre-step`。通知会保留在会话历史中直到压缩替换，不会在单步内无限追加。

### 当前 workspace

- `dsh-working-directory/src/index.ts:163-165`：`ctx.workingDirectory.get(agent.session)` 读取会话已提交的工作目录；这是无文件 I/O 的只读投影读取。本包通过 `ctx.get('workingDirectory')` 可选取得该服务，不把它列为必需 `inject`。
- `dsh-working-directory/src/index.ts:167-175`：`host(session)` 返回非本地执行主机选择。若存在，本地文件系统不能代表 Agent 工具实际操作的目录，本包只输出“以 `dm_get_status` 为准”的诊断，不误读本地副本。
- 可选服务缺失或投影读取失败时，回退到 `agent.session.header.cwd`，并且只接受非空绝对路径。`header.cwd` 是原始项目目录；服务正常时始终优先用 `workingDirectory.get(session)`，因此会话内目录变更可被感知。

### 权威状态与阶段信息

状态文件位置为 `<workspace>/.dm-workflow/state.json`。本包不解析或复制整套状态校验，只调用 `@datamining-flow/dm-workflow` 的只读 `getGuardSnapshot(workspace)`：

- 文件不存在：直接给出未初始化边界，甚至不加载工作流模块。
- `{ ok: false, initialized: false, code: 'PROJECT_NOT_INITIALIZED' }`：未初始化边界。
- `{ ok: true, initialized: true, status: 'in_progress' }`：从 `currentStage` 与 `stages` 取当前阶段，从工作流返回的阶段对象读取 `order`、`title`、`artifactPath`、`requiredFields`（也兼容 `required`）。`stages` 若是按 `stageOrder` 排列、不带 `id` 的位置数组，也能正确对应。
- `status: 'completed'`：只读交付边界。
- 其余失败、缺失字段、未知状态或当前阶段不在权威阶段表内：输出状态诊断，提示 `dm_get_status`，不渲染原始错误消息或未校验字段。

工作流阶段对象中的 `requiredFields`/`required` 是主要来源；`STAGE_HINTS` 只保存允许的真实计算提示，以及旧版只读快照缺少标题、工件路径或字段列表时的最小显示回退。它不参与工件校验，也不决定阶段推进。

模块解析先尝试 `import('@datamining-flow/dm-workflow')`，失败后再按同包布局懒加载 `../dm-workflow/index.js`，成功结果在进程内缓存。`dm-entry` 已把 `dm-workflow` 声明为依赖，Preset 也同时挂载两包。若只部署守卫而缺少带 `getGuardSnapshot` 的工作流包，每次步骤都会 fail-open 为诊断，而不是崩溃。

## 输出情形

1. **未初始化**：明确提示“尚未初始化：先 dm_init_project；不要执行后续阶段/不要手改状态”，初始化后用 `dm_get_status` 核对并从 `goal` 开始。
2. **进行中**：包含脱敏后的项目标题；当前阶段 `order`、`id`、`title`；固定工件路径；该工件的必需字段；当前阶段允许的真实计算（目标阶段通常只读核对，EDA、预处理、建模、评估和交付分别对应 Python/Shell 的真实操作）；唯一推进调用 `dm_submit_stage(stage="<current>")`；禁止提交其他阶段、禁止修改状态文件、不得伪造结果；`VALIDATION_FAILED` 时只修复当前阶段并重试，之后再次 `dm_get_status`。上下文同时说明其他工具仍可用，但只能服务当前阶段的真实计算、只读检查或诊断。
3. **已完成**：只读交付总结；先 `dm_get_status` 读取已验收工件与指标；不得再调用 `dm_submit_stage`；仅用户明确要求在新 workspace 新建项目时重新开始。
4. **损坏、被手改或读取失败**：不信任状态中的任意字段，不自动修复或覆盖状态；先 `dm_get_status` 获取结构化诊断，仅当诊断返回 `PROJECT_NOT_INITIALIZED` 时才调用 `dm_init_project`，此时适用“尚未初始化：先 dm_init_project；不要执行后续阶段/不要手改状态”；已有状态的问题按诊断处理。内部读取失败以 fail-open 诊断降级，当前步骤仍然继续。
5. **非本地执行主机 / 无法确定 workspace**：只给诊断，不读取不可信的本地副本，不阻断其他工具。

每次注入的总上限为 **1200 个 UTF-16 代码单元**（JS `string.length`）。项目标题最多 48 字符，阶段标题、工件路径、必需字段分别裁剪；不可见控制字符、换行与双向控制字符被规范化。项目标题另做保守的密钥样式脱敏（常见 Bearer、`sk-`、`apiKey=`、`password:`、中文“密码：”等）。除脱敏后的项目标题和上述权威阶段显示字段外，状态中的 `history`、`metrics`、`summary`、`lastFailure`、环境变量或其他任意字段都不进入通知。

## 作用域与集成注意

- **只挂 data-mining Preset**：本包不按 preset 名称做运行时过滤，也不应该全局安装。它依赖 Cordis 的 scoped context：监听器注册在 Preset 的上下文里，只有该作用域的 agent 事件会到达它。真实 Cordis fiber 的加载/分发/卸载已在测试中验证；模拟的 scoped bus 验证了其他作用域没有收到通知。若把本行移到 Host 根上下文，它会覆盖加载作用域中的其他 Agent，这是挂载位置导致的行为。
- **软约束不是安全边界**：模型仍可能忽略上下文；工具代码和工件校验才是硬约束。本包不改变工具 schema、不隐藏工具、不阻止直接调用其他阶段工具（工具会自行返回结构化错误）。
- **读取快照不等于冻结执行**：`agent/pre-step` 读取的是读取瞬间的权威状态。若同一 Agent 的工具在一次步骤内推进状态，后续调用仍由 `dm-workflow` 的实时校验裁决；下一步边界会重新读取。
- **远端执行目录**：本包只校验本地文件系统。选择非本地执行主机时只给诊断；当前 data-mining Preset 未启用远端执行主机功能，普通本地会话使用 `workingDirectory.get(session)`。
- **文件卫生**：在调用工作流前，本包用 `lstat`、`realpath` 和大小检查确认状态文件是 workspace 内的普通文件且不超过 1 MiB；逃逸的目录 junction/符号链接、目录或超限文件直接按无效状态诊断，不交给解析器。此检查只读，不创建、修复或清理任何文件。
- **工作流快照接口**：依赖 `dm-workflow@0.1.0` 提供的 `getGuardSnapshot` 只读导出。若未来快照字段改名，应同步本包的字段适配并重新跑测试；不要改为直接相信 `state.json` 的任意字段。

本包未自行安装到任何 profile，也未在测试中触碰 desktop/lab profile；集成验收由宿主/根任务完成。

## 测试

`dmflow/scripts/test-dm-stage-guard.mjs` 使用内置 `node:test`、`node:assert/strict` 与临时目录，覆盖：

- 清单与 Host 导出；监听器注册与卸载清理；真实 Cordis fiber 的加载、waterfall 分发与 `dispose()` 清理
- `reject`、非法决策直通；保留 `startsRequestSeries` 与其他字段；原决策/消息/数组不变；通知已冻结
- Preset 作用域模拟；未初始化、损坏/手改、内部失败 fail-open、各种畸形快照
- 六个 `in_progress` 阶段的标题、order/id、工件、必需字段、唯一推进调用、其他阶段不出现；权威元数据覆盖显示回退
- `completed` 只读交付边界；工作目录服务、header 回退、远端主机诊断
- 长标题/阶段元数据截断；标题脱敏；额外状态/快照字段不泄漏；重复步骤每条只追加一条且不调用 `agent.inject`
- 只读文件卫生：逃逸 junction/符号链接、目录、超过 1 MiB 的状态
- 与真实 `dm-workflow` 的懒加载联调：初始化前/后、真实快照字段、状态字节不变、篡改状态只诊断不修复

在仓库根 `dmflow/` 运行：

```powershell
node --test .\scripts\test-dm-stage-guard.mjs
```

测试不需要网络、不需要安装依赖到 profile、不执行 git commit。
