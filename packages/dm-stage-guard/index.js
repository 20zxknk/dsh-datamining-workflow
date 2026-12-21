/**
 * dm-stage-guard — advisory, read-only stage-boundary context for data-mining agents.
 *
 * Plain Host Cordis plugin. Mount it inside the data-mining preset's scoped
 * context; the agent/pre-step waterfall listener then sees only that scope.
 * The workflow tools remain the enforcement point.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const name = 'dm-stage-guard'
export const DEFAULT_MAX_CHARS = 1200

const STATE_RELATIVE_PATH = '.dm-workflow/state.json'
const ARTIFACT_DIRECTORY = '.dm-workflow/artifacts'
const MAX_STATE_BYTES = 1024 * 1024
const MAX_TITLE_CHARS = 48
const MAX_STAGE_TITLE_CHARS = 36
const MAX_ARTIFACT_CHARS = 160
const MAX_REQUIRED_CHARS = 360
const NOTICE_SUMMARY = '数据挖掘当前阶段边界'

/**
 * Display-only navigation hints. Authoritative order/title/artifact/required
 * values come from dm-workflow's getGuardSnapshot(); these fill gaps in an
 * older snapshot and describe allowed real computation from the Skill.
 * Artifact validation is never duplicated here.
 */
const STAGE_HINTS = Object.freeze({
  goal: Object.freeze({
    order: 1,
    title: '目标定义',
    artifactPath: `${ARTIFACT_DIRECTORY}/01_goal.json`,
    required: Object.freeze(['objective', 'problemType', 'primaryMetric', 'successCriteria', 'targetColumn']),
    compute: '可用 Python/Shell 只读核对数据字典、预测单位、目标列与指标口径；本阶段不建模、不评估。',
  }),
  eda: Object.freeze({
    order: 2,
    title: '探索性数据分析',
    artifactPath: `${ARTIFACT_DIRECTORY}/02_eda.json`,
    required: Object.freeze(['datasetPath', 'rowCount', 'columnCount', 'targetColumn', 'missingRate', 'dtypes|columns', 'leakageCandidates']),
    compute: '用 Python/Shell 做真实 EDA（schema、缺失、分布、重复、泄漏风险）；不训练最终模型。',
  }),
  preparation: Object.freeze({
    order: 3,
    title: '数据准备',
    artifactPath: `${ARTIFACT_DIRECTORY}/03_preparation.json`,
    required: Object.freeze([
      'targetColumn', 'featureCount', 'trainRows', 'validationRows', 'missingStrategy', 'encoding',
      'scaling', 'featureEngineering', 'leakageChecks', 'fitOnTrainOnly', 'outputDatasetPath', 'rowCount',
    ]),
    compute: '用 Python/Shell 真实清洗、编码、缩放、构造特征并切分；预处理只可在训练折拟合，禁止泄漏。',
  }),
  modeling: Object.freeze({
    order: 4,
    title: '建模',
    artifactPath: `${ARTIFACT_DIRECTORY}/04_modeling.json`,
    required: Object.freeze([
      'validationStrategy', 'folds', 'baselineModel', 'candidateModels', 'primaryMetric', 'baselineScore',
      'bestModel', 'bestScore', 'comparison', 'trainRows', 'validationRows', 'testSetUsedForTuning',
    ]),
    compute: '用 Python/Shell 训练基线与候选模型、做交叉验证并记录真实指标；最终 test 不得用于调参。',
  }),
  evaluation: Object.freeze({
    order: 5,
    title: '评估',
    artifactPath: `${ARTIFACT_DIRECTORY}/05_evaluation.json`,
    required: Object.freeze([
      'testMetrics', 'baselineTestScore', 'bestModel', 'baselineComparison', 'leakageChecked',
      'overfittingReviewed', 'limitations', 'testSetUsedForTuning', 'testRows',
    ]),
    compute: '用 Python/Shell 在最终留出 test 上评估一次，复核泄漏、过拟合、残差与局限；不得回调超参。',
  }),
  delivery: Object.freeze({
    order: 6,
    title: '交付',
    artifactPath: `${ARTIFACT_DIRECTORY}/06_delivery.json`,
    required: Object.freeze(['reportPath', 'artifacts', 'summary', 'reproducibility']),
    compute: '可用 Python/Shell 校验并整理真实报告、模型/结果与复现材料；不得伪造指标、工件内容或路径。',
  }),
})

let cachedWorkflow

function normalizeMaxChars(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CHARS
}

/** Clip to a UTF-16 length bound without leaving a dangling high surrogate. */
function clip(value, maxChars) {
  if (typeof value !== 'string' || maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  if (maxChars === 1) return '…'
  let result = ''
  let used = 0
  for (const character of value) {
    if (used + character.length > maxChars - 1) break
    result += character
    used += character.length
  }
  return `${result}…`
}

function cleanText(value, maxChars, redact = false) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
  if (redact) {
    text = text
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已脱敏]')
      .replace(/\b(?:sk|rk|pk|gh[pous]|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, '[已脱敏]')
      .replace(
        /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential|密码|口令|密钥)\s*[:=：]\s*)[^\s,;，；]+/gi,
        '$1[已脱敏]',
      )
  }
  text = text.replace(/\s+/g, ' ').trim()
  return clip(text, maxChars)
}

function safeStageId(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : null
}

function cleanFieldList(value, fallback) {
  if (!Array.isArray(value)) return clip(fallback.join(', '), MAX_REQUIRED_CHARS)
  const fields = []
  for (const entry of value.slice(0, 64)) {
    if (typeof entry !== 'string') continue
    const field = cleanText(entry, 64, true)
    if (field !== '') fields.push(field)
  }
  if (fields.length === 0) return clip(fallback.join(', '), MAX_REQUIRED_CHARS)
  return clip(fields.join(', '), MAX_REQUIRED_CHARS)
}

function normalizeStage(raw, fallbackId) {
  if (raw === null || typeof raw !== 'object') return undefined
  const id = safeStageId(raw.id ?? fallbackId)
  if (id === null) return undefined
  const hint = STAGE_HINTS[id]
  const order = Number.isSafeInteger(raw.order) && raw.order >= 1
    ? raw.order
    : hint?.order
  if (!Number.isSafeInteger(order)) return undefined
  const title = cleanText(raw.title, MAX_STAGE_TITLE_CHARS, true) || hint?.title || id
  const rawArtifactPath = typeof raw.artifactPath === 'string' && raw.artifactPath.trim() !== ''
    ? raw.artifactPath
    : typeof raw.artifact === 'string' && raw.artifact.trim() !== ''
      ? `${ARTIFACT_DIRECTORY}/${raw.artifact.trim()}`
      : ''
  const artifactPath = cleanText(rawArtifactPath, MAX_ARTIFACT_CHARS, true) || hint?.artifactPath
  if (artifactPath === undefined || artifactPath === '') return undefined
  // getGuardSnapshot() exposes requiredFields; some read-only STAGES shapes
  // expose the same authoritative list as `required`. Prefer the snapshot's
  // field and only use static hints when neither is available.
  const required = cleanFieldList(raw.requiredFields ?? raw.required, hint?.required ?? [])
  const compute = hint?.compute ?? '按 dm-workflow Skill 使用 Python/Shell 进行当前阶段的真实计算；不得伪造结果。'
  return { id, order, title, artifactPath, required, compute }
}

function projectTitle(snapshot) {
  const title = cleanText(snapshot?.title, MAX_TITLE_CHARS, true)
  return title === '' ? '（未命名项目）' : title
}

function renderUninitialized(maxChars) {
  return clip([
    '【dm-stage-guard｜阶段边界】',
    '尚未初始化：先 dm_init_project；不要执行后续阶段/不要手改状态。',
    '初始化后调用 dm_get_status 核对，并仅从 goal 阶段开始。',
  ].join('\n'), maxChars)
}

function renderDiagnostic(kind, maxChars) {
  const lines = ['【dm-stage-guard｜阶段状态诊断】']
  if (kind === 'remote') {
    lines.push(
      '当前会话选择了非本地执行主机；守卫只读本地 workspace，无法核验远端 .dm-workflow/state.json。',
      '不要手改状态/不要跳阶段；先调用 dm_get_status 获取结构化诊断，并以工具对 currentStage 的校验为准。',
    )
  } else if (kind === 'workspace') {
    lines.push(
      '无法确定当前 workspace 的绝对路径；不要执行后续阶段/不要手改状态。',
      '先确认工作目录，再调用 dm_get_status 获取结构化诊断。',
    )
  } else if (kind === 'readError') {
    lines.push(
      '阶段守卫读取或校验权威状态失败（已 fail-open）：不信任状态字段，不要手改、覆盖或自动修复 .dm-workflow/state.json。',
      '不要执行后续阶段；不要用 dm_submit_stage 跳过诊断。',
      '先调用 dm_get_status 获取结构化诊断；仅当返回 PROJECT_NOT_INITIALIZED 时，再调用 dm_init_project。',
    )
  } else {
    lines.push(
      '阶段状态损坏、无效或疑似被手改：不信任其中任意字段，不要执行后续阶段/不要手改状态/不要自动修复 .dm-workflow/state.json。',
      '先调用 dm_get_status 获取结构化诊断；仅当返回 PROJECT_NOT_INITIALIZED 时，再调用 dm_init_project。',
      '只有该未初始化诊断适用：“尚未初始化：先 dm_init_project；不要执行后续阶段/不要手改状态”；已有状态的问题按 dm_get_status 诊断处理。',
      '在诊断明确 currentStage 前不要调用 dm_submit_stage。',
    )
  }
  return clip(lines.join('\n'), maxChars)
}

function renderInProgress(snapshot, stage, maxChars) {
  const title = projectTitle(snapshot)
  return clip([
    '【dm-stage-guard｜当前阶段边界】',
    `项目：${JSON.stringify(title)}`,
    `当前阶段：order=${stage.order}｜id=${stage.id}｜title=${stage.title}`,
    `当前必须生成的工件：${stage.artifactPath}`,
    `该工件的必需字段：${stage.required}（导航摘要，权威校验以 dm_submit_stage 返回为准）`,
    `当前阶段允许的真实计算：${stage.compute}`,
    `当前唯一允许推进工具的调用：dm_submit_stage(stage="${stage.id}")`,
    `禁止 dm_submit_stage 其他阶段；禁止修改 ${STATE_RELATIVE_PATH}；不得伪造结果、指标或路径。`,
    '其他工具仍可用，但只可服务当前阶段的真实计算、只读检查或诊断。',
    '若返回结构化 VALIDATION_FAILED：只修复当前阶段并重试；提交/修复后再次调用 dm_get_status 核对。',
  ].join('\n'), maxChars)
}

function renderCompleted(snapshot, maxChars) {
  const title = projectTitle(snapshot)
  return clip([
    '【dm-stage-guard｜交付已完成】',
    `项目：${JSON.stringify(title)}`,
    '状态：completed（六阶段均已验收，只读交付）。',
    '先调用 dm_get_status 读取已验收工件、指标与限制，再总结业务结论、复现步骤与后续建议。',
    '不得再调用 dm_submit_stage 提交任何阶段；除非用户明确要求在新 workspace 新建项目并完成初始化。',
    `禁止修改 ${STATE_RELATIVE_PATH}；不得重写、伪造或绕过已验收结果。`,
  ].join('\n'), maxChars)
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Guard-owned filesystem hygiene before asking dm-workflow to validate.
 * Never writes; rejects links that escape the workspace and oversized files.
 */
async function inspectStateFile(workspace) {
  const root = await fs.realpath(workspace)
  const statePath = path.join(root, '.dm-workflow', 'state.json')
  let info
  try {
    info = await fs.lstat(statePath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing'
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_STATE_BYTES) return 'invalid'
  const realStatePath = await fs.realpath(statePath)
  return isWithin(root, realStatePath) ? 'present' : 'invalid'
}

function resolveWorkspace(ctx, agent) {
  let directory
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (service && typeof service.get === 'function') {
      const session = agent?.session
      if (typeof service.host === 'function') {
        const host = service.host(session)
        if (host !== undefined && host !== null) return { kind: 'remote' }
      }
      directory = service.get(session)
    }
  } catch {
    // Fall through to the immutable Session header; per-step failures stay contained.
  }
  if (typeof directory !== 'string' || directory === '') {
    const headerDirectory = agent?.session?.header?.cwd
    if (typeof headerDirectory === 'string') directory = headerDirectory
  }
  if (typeof directory !== 'string' || directory === '' || !path.isAbsolute(directory)) {
    return { kind: 'workspace' }
  }
  return { kind: 'local', directory }
}

async function loadWorkflowModule() {
  if (cachedWorkflow !== undefined) return cachedWorkflow
  const candidates = [
    '@datamining-flow/dm-workflow',
    new URL('../dm-workflow/index.js', import.meta.url).href,
  ]
  let lastError
  for (const specifier of candidates) {
    try {
      const loaded = await import(specifier)
      const workflow = typeof loaded?.getGuardSnapshot === 'function'
        ? loaded
        : typeof loaded?.default?.getGuardSnapshot === 'function'
          ? loaded.default
          : undefined
      if (workflow !== undefined) {
        cachedWorkflow = workflow
        return workflow
      }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('dm-workflow getGuardSnapshot is unavailable')
}

/**
 * Build one bounded boundary text. Every failure is contained and turned into
 * a short diagnostic, so a guard problem never prevents the proposed step.
 */
export async function buildStageBoundary(agent, ctx, options = {}) {
  const maxChars = normalizeMaxChars(options.maxChars)
  try {
    const location = resolveWorkspace(ctx, agent)
    if (location.kind !== 'local') return renderDiagnostic(location.kind, maxChars)
    const fileState = await inspectStateFile(location.directory)
    if (fileState === 'missing') return renderUninitialized(maxChars)
    if (fileState === 'invalid') return renderDiagnostic('invalid', maxChars)

    let snapshot
    try {
      const loadWorkflow = options.loadWorkflow ?? loadWorkflowModule
      const workflow = await loadWorkflow()
      if (!workflow || typeof workflow.getGuardSnapshot !== 'function') {
        return renderDiagnostic('readError', maxChars)
      }
      snapshot = await workflow.getGuardSnapshot(location.directory)
    } catch {
      return renderDiagnostic('readError', maxChars)
    }
    if (snapshot === null || typeof snapshot !== 'object') return renderDiagnostic('readError', maxChars)

    const failureCode = snapshot.code ?? snapshot.error?.code
    if (snapshot.initialized === false && failureCode === 'PROJECT_NOT_INITIALIZED') {
      return renderUninitialized(maxChars)
    }
    if (snapshot.ok !== true || snapshot.initialized !== true) return renderDiagnostic('invalid', maxChars)

    if (snapshot.status === 'completed') return renderCompleted(snapshot, maxChars)
    if (snapshot.status !== 'in_progress') return renderDiagnostic('invalid', maxChars)

    const currentStage = safeStageId(snapshot.currentStage)
    if (currentStage === null || !Array.isArray(snapshot.stages)) return renderDiagnostic('invalid', maxChars)
    // Current snapshots include id on each stage entry. A positional shape
    // mirroring getStatus() can omit it while stageOrder still carries the
    // canonical ids, so accept both.
    let rawStage = snapshot.stages.find((entry) => entry !== null && typeof entry === 'object' && entry.id === currentStage)
    if (rawStage === undefined && Array.isArray(snapshot.stageOrder)) {
      const stageIndex = snapshot.stageOrder.indexOf(currentStage)
      if (stageIndex >= 0 && stageIndex < snapshot.stages.length) rawStage = snapshot.stages[stageIndex]
    }
    const stage = normalizeStage(rawStage, currentStage)
    if (stage === undefined || stage.id !== currentStage) return renderDiagnostic('invalid', maxChars)
    return renderInProgress(snapshot, stage, maxChars)
  } catch {
    return renderDiagnostic('readError', maxChars)
  }
}

/**
 * Construct the same durable notice shape used by other user-context
 * producers. Session.append snapshots/freezes it; freezing here also keeps the
 * returned pre-step decision batch immutable for downstream listeners.
 */
export function createBoundaryMessage(text, summary = NOTICE_SUMMARY, id = randomUUID()) {
  const safeSummary = clip(cleanText(summary, 120), 120) || NOTICE_SUMMARY
  return Object.freeze({
    id: String(id),
    role: 'user',
    content: Object.freeze([
      Object.freeze({ type: 'text', text: String(text) }),
    ]),
    source: Object.freeze({
      kind: 'dm-stage-guard',
      form: 'notice',
      summary: safeSummary,
    }),
  })
}

/**
 * Build a Cordis plugin object. `options.loadWorkflow` and `options.maxChars`
 * exist for deterministic tests; the default Host entry uses the real
 * dm-workflow module and the 1200-character bound.
 */
export function createStageGuard(options = {}) {
  const runtimeOptions = {
    loadWorkflow: options.loadWorkflow,
    maxChars: normalizeMaxChars(options.maxChars),
  }
  return {
    name,
    apply(ctx) {
      if (!ctx || typeof ctx.on !== 'function') {
        throw new TypeError('dm-stage-guard requires a Cordis context exposing ctx.on')
      }
      // ctx.on is a Cordis fiber effect: unloading the preset/plugin context
      // disposes this listener. No timers, global registries, or per-agent state.
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (decision === null || typeof decision !== 'object' || decision.kind !== 'enter') return decision
        if (!Array.isArray(decision.messages)) return decision
        let text
        try {
          text = await buildStageBoundary(payload?.agent, ctx, runtimeOptions)
        } catch {
          text = renderDiagnostic('readError', runtimeOptions.maxChars)
        }
        if (typeof text !== 'string' || text === '') return decision
        try {
          const notice = createBoundaryMessage(text)
          return { ...decision, messages: [...decision.messages, notice] }
        } catch {
          return decision
        }
      })
    },
  }
}

/** Plain Host Cordis entry: named exports only, no bundle patch, no required services. */
export function apply(ctx) {
  createStageGuard().apply(ctx)
}
