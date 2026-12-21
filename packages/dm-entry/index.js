/**
 * Human-facing `/dm-start` command for the normative data-mining workflow.
 *
 * The command prepares or reads the workspace state through the dm-workflow
 * engine, then explicitly submits a model-visible follow-up turn to the
 * receiving Agent. It never runs analysis itself and never duplicates the
 * engine's stage validation.
 */

export const name = 'dm-start'
export const inject = ['commands']

const START_NAME = 'dm-start'
const KNOWN_CURRENT_STAGES = new Set([
  'goal',
  'eda',
  'preparation',
  'modeling',
  'evaluation',
  'delivery',
  'completed',
])

/** Default lazy loader: keep the command importable without a composed Host runtime. */
function loadWorkflowPackage() {
  return import('@datamining-flow/dm-workflow')
}

/** Official immutable UserMessage factory, resolved only when a command actually runs. */
async function loadUserMessageFactory() {
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  return createUserMessage
}

/**
 * Read the Session's current committed workspace.
 *
 * `workingDirectory.get()` is the authoritative current directory (including a
 * Host-side workspace move). The immutable Session header is only a fallback
 * for a composition that does not mount the working-directory service.
 *
 * @param ctx Host plugin context.
 * @param agent Receiving Agent supplied by the command invocation.
 * @returns Absolute workspace path, or undefined when neither source has one.
 */
export function resolveSessionWorkspace(ctx, agent) {
  const directoryService = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
  const current = typeof directoryService?.get === 'function'
    ? directoryService.get(agent.session)
    : undefined
  const workspace = typeof current === 'string' && current.length > 0
    ? current
    : agent?.session?.header?.cwd
  return typeof workspace === 'string' && workspace.length > 0 ? workspace : undefined
}

/** Render a structured workflow failure without exposing stack traces or internals. */
export function formatWorkflowFailure(error) {
  if (error !== null && typeof error === 'object') {
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'WORKFLOW_ERROR'
    const message = typeof error.message === 'string' && error.message.length > 0 ? error.message : '未提供错误详情'
    return `${code}: ${message}`
  }
  return typeof error === 'string' && error.length > 0 ? error : '未知工作流错误'
}

/**
 * Build the explicit model-facing instruction submitted after state is known.
 * Dynamic values are JSON literals, keeping a title or path from masquerading
 * as workflow instructions.
 */
export function buildDmStartPrompt({ mode, workspace, title, currentStage, status }) {
  const workspaceLiteral = JSON.stringify(workspace)
  const titleLiteral = JSON.stringify(title)
  const stageLiteral = JSON.stringify(currentStage)
  const origin = mode === 'created' ? '本次已初始化新项目' : '已复用现有项目（状态未被覆盖）'

  if (currentStage === 'completed') {
    return [
      '[dm-start 工作流指令]',
      `状态来源：${origin}；工作区 workspace=${workspaceLiteral}；项目标题 title=${titleLiteral}；currentStage=${stageLiteral}；status=${JSON.stringify(status)}。`,
      '',
      '这是已完成的规范化数据挖掘项目。请立即调用 skill 工具，参数 {"name":"dm-workflow"}，加载并遵循 dm-workflow Skill。',
      `先调用 dm_get_status，参数 {"workspace":${workspaceLiteral}}，核对权威状态。禁止修改 .dm-workflow/state.json，禁止再次调用 dm_submit_stage，禁止重复执行、改写或伪造已经验收的阶段工件。`,
      '基于实际状态与交付工件向用户简要总结已完成的内容、主要产物及使用限制；若用户要开始新项目，应指导其选择新的工作区并重新执行 /dm-start。',
    ].join('\n')
  }

  return [
    '[dm-start 工作流指令]',
    `状态来源：${origin}；工作区 workspace=${workspaceLiteral}；项目标题 title=${titleLiteral}；currentStage=${stageLiteral}；status=${JSON.stringify(status)}。`,
    '',
    '请立即执行以下数据挖掘工作协议：',
    `1. 先调用 skill 工具，参数 {"name":"dm-workflow"}，加载并严格遵循返回的 dm-workflow Skill。Skill 是六阶段规则、各阶段验收字段和工件要求的权威说明；本指令不替代它。`,
    `2. 调用 dm_get_status，参数 {"workspace":${workspaceLiteral}}，读取权威状态。所有 dm_init_project、dm_get_status、dm_submit_stage 调用都必须显式携带同一个 workspace=${workspaceLiteral}。`,
    `3. 本轮只处理 currentStage=${stageLiteral}。严格按 goal → eda → preparation → modeling → evaluation → delivery 顺序推进；禁止跳步、回退、提前执行后续阶段，禁止手工修改 .dm-workflow/state.json，禁止伪造指标、路径、命令输出或运行结果。`,
    '4. 使用当前预设提供的 shell 工具真实执行所需计算（Windows 为 pwsh，其他平台为 bash），可运行 Python 或分析命令完成当前阶段的探查、清洗、训练或评估，并把真实输出写入 Skill 要求的本阶段 workspace 相对工件路径。缺少工具或数据时如实报告，不虚构结果。',
    `5. 当前阶段工件齐备后，调用 dm_submit_stage，参数 {"stage":${stageLiteral},"workspace":${workspaceLiteral}}。若返回 VALIDATION_FAILED 等结构化错误，只按错误中的字段与规则修复当前阶段工件并重试；不得绕过校验，不得改报其他阶段。`,
    '6. 提交被接受后再次调用 dm_get_status，向用户简要汇报实际结果、关键指标、产物以及真正的下一步，然后停止。不要在同一轮继续执行新的 currentStage。',
  ].join('\n')
}

/** Build the direct UI summary returned by the command plane. */
function buildReceipt({ mode, workspace, title, currentStage, status }) {
  if (mode === 'created') {
    return [
      `已初始化数据挖掘项目「${title}」。`,
      `工作区：${workspace}`,
      `当前阶段：${currentStage}（${status}）。`,
      '已向当前 Agent 发送指令：加载 dm-workflow Skill，仅执行当前阶段，并用 dm_submit_stage 提交验收。',
    ].join('\n')
  }
  if (currentStage === 'completed') {
    return [
      `数据挖掘项目「${title}」已完成，现有状态保持不变，未覆盖或重新初始化。`,
      `工作区：${workspace}`,
      '已向当前 Agent 发送指令：加载 dm-workflow Skill，核对已完成状态并总结实际交付。',
    ].join('\n')
  }
  return [
    `已保留现有数据挖掘项目「${title}」，未覆盖状态。`,
    `工作区：${workspace}`,
    `当前阶段：${currentStage}（${status}）。`,
    '已向当前 Agent 发送续跑指令：加载 dm-workflow Skill，仅继续当前阶段，并用 dm_submit_stage 提交验收。',
  ].join('\n')
}

/**
 * Create the command handler. Dependencies are injectable so offline tests can
 * exercise the real state/transition logic without loading the Host runtime.
 */
export function createDmStartHandler({
  ctx,
  loadWorkflow = loadWorkflowPackage,
  loadMessageFactory = loadUserMessageFactory,
} = {}) {
  return async function handleDmStart(invocation) {
    try {
      const workspace = resolveSessionWorkspace(ctx, invocation.agent)
      if (workspace === undefined) {
        return {
          kind: 'error',
          text: `${START_NAME} 没有执行：当前会话未记录可用工作区。`,
        }
      }

      const titleInput = invocation.rawInput.trim()
      const workflow = await loadWorkflow()
      const initArgs = titleInput.length > 0 ? { workspace, title: titleInput } : { workspace }
      const init = await workflow.initProject(initArgs)

      let mode
      if (init?.ok === true) {
        mode = 'created'
      } else if (init?.error?.code === 'ALREADY_INITIALIZED') {
        mode = 'existing'
      } else {
        return {
          kind: 'error',
          text: `${START_NAME} 未发送给 Agent：${formatWorkflowFailure(init?.error)}`,
        }
      }

      // Always read the authoritative status before instructing the model.
      // For an existing project this is the only state access after init refused
      // to overwrite; no reset, write, or stage advancement occurs here.
      const current = await workflow.getStatus({ workspace })
      if (current?.ok !== true) {
        return {
          kind: 'error',
          text: `${START_NAME} 未发送给 Agent：${formatWorkflowFailure(current?.error)}`,
        }
      }
      const { currentStage, status } = current
      const validInProgress = status === 'in_progress' && KNOWN_CURRENT_STAGES.has(currentStage) && currentStage !== 'completed'
      const validCompleted = status === 'completed' && currentStage === 'completed'
      if (!validInProgress && !validCompleted) {
        return {
          kind: 'error',
          text: `${START_NAME} 未发送给 Agent：工作流状态不一致（currentStage=${JSON.stringify(currentStage)}，status=${JSON.stringify(status)}）。`,
        }
      }

      const title = typeof current.title === 'string' && current.title.trim().length > 0
        ? current.title
        : titleInput.length > 0 ? titleInput : '未命名项目'
      const prompt = buildDmStartPrompt({ mode, workspace, title, currentStage, status })

      const createUserMessage = await loadMessageFactory()
      const message = createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
      // Command results are rendered outside model history. followup() is the
      // model-visible submission: it queues an ordinary turn and wakes the
      // receiving Agent, exactly as used by shipped command producers.
      invocation.agent.followup(message)

      return {
        kind: 'success',
        text: buildReceipt({ mode, workspace, title, currentStage, status }),
      }
    } catch (error) {
      return {
        kind: 'error',
        text: `${START_NAME} 执行失败：${formatWorkflowFailure(error?.message !== undefined ? { code: error?.code ?? 'COMMAND_FAILED', message: error.message } : error)}`,
      }
    }
  }
}

/** Register the global slash command with the real dsh-commands registry. */
export function apply(ctx) {
  ctx.commands.register({
    name: START_NAME,
    description: '初始化或续跑规范化六阶段数据挖掘工作流（data-mining 预设）',
    input: { hint: '[可选项目标题]' },
    handler: createDmStartHandler({ ctx }),
  })
}
