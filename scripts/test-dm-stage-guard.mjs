import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEFAULT_MAX_CHARS,
  apply,
  buildStageBoundary,
  createBoundaryMessage,
  createStageGuard,
  name,
} from '../packages/dm-stage-guard/index.js'

const STAGE_SPECS = [
  {
    id: 'goal',
    order: 1,
    title: '目标定义',
    artifact: '01_goal.json',
    artifactPath: '.dm-workflow/artifacts/01_goal.json',
    required: ['objective', 'problemType', 'primaryMetric', 'successCriteria', 'targetColumn'],
  },
  {
    id: 'eda',
    order: 2,
    title: '探索性数据分析',
    artifact: '02_eda.json',
    artifactPath: '.dm-workflow/artifacts/02_eda.json',
    required: ['datasetPath', 'rowCount', 'columnCount', 'targetColumn', 'missingRate', 'dtypes|columns', 'leakageCandidates'],
  },
  {
    id: 'preparation',
    order: 3,
    title: '数据准备',
    artifact: '03_preparation.json',
    artifactPath: '.dm-workflow/artifacts/03_preparation.json',
    required: ['targetColumn', 'featureCount', 'trainRows', 'validationRows', 'missingStrategy', 'encoding', 'scaling', 'featureEngineering', 'leakageChecks', 'fitOnTrainOnly', 'outputDatasetPath', 'rowCount'],
  },
  {
    id: 'modeling',
    order: 4,
    title: '建模',
    artifact: '04_modeling.json',
    artifactPath: '.dm-workflow/artifacts/04_modeling.json',
    required: ['validationStrategy', 'folds', 'baselineModel', 'candidateModels', 'primaryMetric', 'baselineScore', 'bestModel', 'bestScore', 'comparison', 'trainRows', 'validationRows', 'testSetUsedForTuning'],
  },
  {
    id: 'evaluation',
    order: 5,
    title: '评估',
    artifact: '05_evaluation.json',
    artifactPath: '.dm-workflow/artifacts/05_evaluation.json',
    required: ['testMetrics', 'baselineTestScore', 'bestModel', 'baselineComparison', 'leakageChecked', 'overfittingReviewed', 'limitations', 'testSetUsedForTuning', 'testRows'],
  },
  {
    id: 'delivery',
    order: 6,
    title: '交付',
    artifact: '06_delivery.json',
    artifactPath: '.dm-workflow/artifacts/06_delivery.json',
    required: ['reportPath', 'artifacts', 'summary', 'reproducibility'],
  },
]

function snapshotFor(stageId, overrides = {}) {
  const completed = stageId === 'completed'
  const current = STAGE_SPECS.find((stage) => stage.id === stageId)
  return {
    ok: true,
    initialized: true,
    workspace: 'WORKSPACE_PLACEHOLDER',
    projectId: 'project-fixture-1',
    title: '鸢尾花分类项目',
    status: completed ? 'completed' : 'in_progress',
    currentStage: completed ? 'completed' : stageId,
    nextStage: completed ? null : stageId,
    completed,
    canonicalStage: completed ? 'completed' : stageId,
    stageOrder: STAGE_SPECS.map((stage) => stage.id),
    // Exercise the positional getStatus()-shaped variant: entries omit the
    // map key (id) and stageOrder carries canonical ids. The integration test
    // below also verifies the live getGuardSnapshot() which adds id/required.
    stages: STAGE_SPECS.map(({ id, required, ...stage }) => ({
      ...stage,
      status: completed || stage.order < (current?.order ?? 0) ? 'accepted' : stage.id === stageId ? 'in_progress' : 'pending',
      submittedAt: null,
      acceptedAt: completed || stage.order < (current?.order ?? 0) ? '2026-01-01T00:00:00.000Z' : null,
      artifactExists: false,
      requiredFields: [...required],
    })),
    nextAction: completed ? null : { tool: 'dm_submit_stage', stage: stageId },
    nextActions: completed ? [] : [`dm_submit_stage(stage="${stageId}")`],
    ...overrides,
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key])
  return value
}

async function makeTempDir(t, prefix = 'dm-stage-guard-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

async function makeStateWorkspace(t, raw = '{"state":"fixture"}') {
  const directory = await makeTempDir(t)
  await fs.mkdir(path.join(directory, '.dm-workflow'), { recursive: true })
  await fs.writeFile(path.join(directory, '.dm-workflow', 'state.json'), raw, 'utf8')
  return directory
}

function existingMessage(id = 'existing-1', text = '继续当前任务') {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function makeAgent(directory) {
  const calls = { inject: 0 }
  const agent = {
    session: { header: { cwd: directory } },
    inject() {
      calls.inject += 1
      throw new Error('agent.inject must not be used by the pre-step guard')
    },
    calls,
  }
  return agent
}

function makeMockContext({ directory, host, throwGet = false } = {}) {
  const hooks = []
  const calls = { on: [], getService: 0, serviceGet: 0, serviceHost: 0 }
  const ctx = {
    hooks,
    calls,
    get(serviceName) {
      calls.getService += 1
      if (serviceName !== 'workingDirectory' || (directory === undefined && host === undefined)) return undefined
      return {
        get(session) {
          calls.serviceGet += 1
          if (throwGet) throw new Error('projection unavailable')
          return session === undefined ? undefined : directory
        },
        host() {
          calls.serviceHost += 1
          return host
        },
      }
    },
    on(event, listener) {
      calls.on.push(event)
      const hook = {
        event,
        listener,
        active: true,
        dispose() {
          if (!hook.active) return false
          hook.active = false
          return true
        },
      }
      hooks.push(hook)
      return hook.dispose
    },
    dispose() {
      for (const hook of hooks) hook.dispose()
    },
  }
  return ctx
}

function makeDecision(messages = [existingMessage()], extra = {}) {
  return {
    kind: 'enter',
    messages,
    startsRequestSeries: true,
    ...extra,
  }
}

function makePayload(agent, messages = [existingMessage()]) {
  return {
    agent,
    messages,
    turn: 3,
    step: 2,
    signal: new AbortController().signal,
    modelSelection: { provider: 'mock-provider', model: 'mock-model' },
  }
}

async function dispatchPreStep(ctx, payload, terminalDecision) {
  const active = ctx.hooks.filter((hook) => hook.active && hook.event === 'agent/pre-step')
  let cursor = 0
  const next = async () => {
    const hook = active[cursor]
    cursor += 1
    if (hook === undefined) return terminalDecision
    return hook.listener(payload, next)
  }
  return next()
}

function noticeOf(decision) {
  assert.equal(decision.kind, 'enter')
  const message = decision.messages.at(-1)
  assert.equal(message.source.kind, 'dm-stage-guard')
  assert.equal(message.role, 'user')
  assert.equal(message.source.form, 'notice')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  return message
}

function noticeText(decision) {
  return noticeOf(decision).content[0].text
}

function fakeWorkflow(snapshot) {
  const calls = { load: 0, snapshot: [] }
  return {
    calls,
    loadWorkflow: async () => {
      calls.load += 1
      return {
        getGuardSnapshot: async (workspace) => {
          calls.snapshot.push(workspace)
          return snapshot
        },
      }
    },
  }
}

test('manifest and Host plugin export shape', async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../packages/dm-stage-guard/package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.name, '@datamining-flow/dm-stage-guard')
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.type, 'module')
  assert.deepEqual(manifest.exports, { '.': './index.js' })
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.4')
  assert.equal(manifest.dsh, undefined, 'preset-owned plugin does not ship its own bundle patch')
  assert.equal(name, 'dm-stage-guard')
  assert.equal(typeof apply, 'function')
  assert.equal(typeof createStageGuard, 'function')
  assert.equal(DEFAULT_MAX_CHARS, 1200)
})

test('apply registers one agent/pre-step waterfall listener; unload cleans it up; input is not mutated', async (t) => {
  const directory = await makeTempDir(t)
  const ctx = makeMockContext({ directory })
  const agent = makeAgent(directory)
  const original = existingMessage()
  const payload = makePayload(agent, [original])
  const terminal = deepFreeze(makeDecision([original], { applicationMeta: { keep: 'exact' } }))

  assert.equal(apply(ctx), undefined)
  assert.deepEqual(ctx.calls.on, ['agent/pre-step'])
  assert.equal(ctx.hooks.length, 1)

  const result = await dispatchPreStep(ctx, payload, terminal)
  assert.notEqual(result, terminal)
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.applicationMeta, terminal.applicationMeta)
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0], original)
  assert.equal(terminal.messages.length, 1)
  assert.equal(terminal.messages[0], original)
  assert.equal(original.content[0].text, '继续当前任务')
  assert.equal(agent.calls.inject, 0)

  const notice = noticeOf(result)
  assert.match(notice.id, /^[0-9a-f-]{36}$/i)
  assert.ok(notice.source.summary.length <= 120)
  assert.equal(Object.isFrozen(notice), true)
  assert.equal(Object.isFrozen(notice.content), true)
  assert.equal(Object.isFrozen(notice.content[0]), true)
  assert.equal(Object.isFrozen(notice.source), true)
  assert.match(noticeText(result), /尚未初始化：先 dm_init_project；不要执行后续阶段\/不要手改状态。/)

  ctx.dispose()
  assert.equal(ctx.hooks[0].active, false)
  const afterUnload = await dispatchPreStep(ctx, payload, terminal)
  assert.equal(afterUnload, terminal, 'unloaded guard must not contribute a notice')
  assert.equal(terminal.messages.length, 1)
})

test('reject decisions and malformed decisions pass through untouched', async (t) => {
  const directory = await makeStateWorkspace(t)
  const ctx = makeMockContext({ directory })
  createStageGuard({ loadWorkflow: fakeWorkflow(snapshotFor('goal')).loadWorkflow }).apply(ctx)
  const payload = makePayload(makeAgent(directory))

  const reject = Object.freeze({ kind: 'reject' })
  assert.equal(await dispatchPreStep(ctx, payload, reject), reject)

  const malformed = Object.freeze({ kind: 'enter', messages: 'not-an-array' })
  assert.equal(await dispatchPreStep(ctx, payload, malformed), malformed)
})

test('preset scope: the guard only listens on its supplied context, so another agent scope receives no boundary', async (t) => {
  const directory = await makeStateWorkspace(t)
  const bus = []
  function scopedContext(scope) {
    return {
      scope,
      get: () => undefined,
      on(event, listener) {
        const hook = { scope, event, listener, active: true }
        bus.push(hook)
        return () => {
          if (!hook.active) return false
          hook.active = false
          return true
        }
      },
    }
  }
  async function dispatchForAgent(agentScope, payload, terminal) {
    const active = bus.filter((hook) => hook.active && hook.event === 'agent/pre-step'
      && (hook.scope === 'root' || hook.scope === agentScope))
    let cursor = 0
    const next = async () => {
      const hook = active[cursor++]
      return hook === undefined ? terminal : hook.listener(payload, next)
    }
    return next()
  }

  const dmContext = scopedContext('preset:data-mining')
  const chatContext = scopedContext('preset:chat')
  const guard = createStageGuard({ loadWorkflow: fakeWorkflow(snapshotFor('goal')).loadWorkflow })
  guard.apply(dmContext)

  assert.equal(bus.length, 1)
  assert.equal(bus[0].scope, 'preset:data-mining', 'no root/global listener was installed')
  assert.equal(bus.some((hook) => hook.scope === chatContext.scope), false)

  const chatTerminal = makeDecision()
  const chatResult = await dispatchForAgent('preset:chat', makePayload(makeAgent(directory)), chatTerminal)
  assert.equal(chatResult, chatTerminal, 'non-data-mining agent does not receive the guard notice')

  const dmResult = await dispatchForAgent('preset:data-mining', makePayload(makeAgent(directory)), makeDecision())
  assert.equal(dmResult.messages.length, 2)
  assert.match(noticeText(dmResult), /当前阶段：order=1｜id=goal/)
})

test('missing state: uninitialized boundary without loading workflow or writing anything', async (t) => {
  const directory = await makeTempDir(t)
  const ctx = makeMockContext({ directory })
  let loaded = 0
  createStageGuard({
    loadWorkflow: async () => {
      loaded += 1
      throw new Error('workflow must not load for a missing state file')
    },
  }).apply(ctx)

  const agent = makeAgent(directory)
  const result = await dispatchPreStep(ctx, makePayload(agent), makeDecision())
  const text = noticeText(result)
  assert.match(text, /【dm-stage-guard｜阶段边界】/)
  assert.match(text, /尚未初始化：先 dm_init_project；不要执行后续阶段\/不要手改状态。/)
  assert.match(text, /dm_get_status/)
  assert.match(text, /goal/)
  assert.ok(text.length <= DEFAULT_MAX_CHARS)
  assert.equal(loaded, 0)
  assert.equal(agent.calls.inject, 0)
  await assert.rejects(fs.access(path.join(directory, '.dm-workflow', 'state.json')), (error) => error.code === 'ENOENT')
  assert.deepEqual(await fs.readdir(directory), [])
})

test('authoritative PROJECT_NOT_INITIALIZED snapshot maps to the uninitialized boundary', async (t) => {
  const directory = await makeStateWorkspace(t)
  const ctx = makeMockContext({ directory })
  const fake = fakeWorkflow({
    ok: false,
    initialized: false,
    code: 'PROJECT_NOT_INITIALIZED',
    error: { code: 'PROJECT_NOT_INITIALIZED', message: 'fixture', details: {} },
    nextActions: ['dm_init_project'],
  })
  createStageGuard({ loadWorkflow: fake.loadWorkflow }).apply(ctx)
  const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), makeDecision())
  assert.match(noticeText(result), /尚未初始化：先 dm_init_project；不要执行后续阶段\/不要手改状态。/)
  assert.deepEqual(fake.calls.snapshot, [directory])
})

test('corrupt or tampered snapshot: structured-diagnosis boundary, no untrusted fields rendered', async (t) => {
  const sentinel = 'STATE_SECRET_DO_NOT_LEAK_7f31'
  const directory = await makeStateWorkspace(t, JSON.stringify({ apiKey: sentinel, title: sentinel, currentStage: 'delivery' }))
  const ctx = makeMockContext({ directory })
  const fake = fakeWorkflow({
    ok: false,
    initialized: false,
    code: 'STATE_INVALID',
    error: { code: 'STATE_INVALID', message: `corrupt ${sentinel}`, details: { raw: sentinel } },
    title: sentinel,
    apiKey: sentinel,
  })
  createStageGuard({ loadWorkflow: fake.loadWorkflow }).apply(ctx)
  const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), makeDecision())
  const text = noticeText(result)
  assert.match(text, /阶段状态损坏、无效或疑似被手改/)
  assert.match(text, /不信任其中任意字段/)
  assert.match(text, /不要执行后续阶段\/不要手改状态/)
  assert.match(text, /先调用 dm_get_status 获取结构化诊断/)
  assert.match(text, /仅当返回 PROJECT_NOT_INITIALIZED 时，再调用 dm_init_project/)
  assert.match(text, /只有该未初始化诊断适用：“尚未初始化：先 dm_init_project；不要执行后续阶段\/不要手改状态”/)
  assert.match(text, /不要调用 dm_submit_stage/)
  assert.equal(text.includes(sentinel), false)
  assert.equal(text.includes('dm_submit_stage(stage='), false)
  assert.ok(text.length <= DEFAULT_MAX_CHARS)
  assert.equal(await fs.readFile(path.join(directory, '.dm-workflow', 'state.json'), 'utf8'), JSON.stringify({ apiKey: sentinel, title: sentinel, currentStage: 'delivery' }))
})

test('fail-open: loader/snapshot failures become diagnostics and never replace or reject the step', async (t) => {
  const directory = await makeStateWorkspace(t)
  const failure = 'INTERNAL_SECRET_DO_NOT_LEAK_3a9d'
  const cases = [
    ['loader rejects', async () => { throw new Error(`loader exploded ${failure}`) }],
    ['snapshot throws', async () => ({ getGuardSnapshot: async () => { throw new Error(`snapshot exploded ${failure}`) } })],
    ['snapshot is null', async () => ({ getGuardSnapshot: async () => null })],
  ]
  for (const [label, loadWorkflow] of cases) {
    const ctx = makeMockContext({ directory })
    createStageGuard({ loadWorkflow }).apply(ctx)
    const terminal = deepFreeze(makeDecision([existingMessage()], { keep: label }))
    const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), terminal)
    assert.equal(result.kind, 'enter', label)
    assert.equal(result.keep, label)
    assert.equal(result.startsRequestSeries, true)
    assert.equal(result.messages.length, terminal.messages.length + 1)
    const text = noticeText(result)
    assert.match(text, /阶段守卫读取或校验权威状态失败（已 fail-open）/, label)
    assert.match(text, /dm_get_status/, label)
    assert.match(text, /PROJECT_NOT_INITIALIZED/, label)
    assert.match(text, /不要执行后续阶段/, label)
    assert.equal(text.includes(failure), false, label)
    assert.equal(text.includes('exploded'), false, label)
    assert.ok(text.length <= DEFAULT_MAX_CHARS, label)
  }
})

test('invalid snapshot shapes yield bounded structured diagnostics instead of throwing', async (t) => {
  const directory = await makeStateWorkspace(t)
  const malformed = [
    ['empty snapshot', {}],
    ['unknown status', { ...snapshotFor('goal'), status: 'paused' }],
    ['missing stages', { ...snapshotFor('goal'), stages: null }],
    ['unknown current stage', { ...snapshotFor('goal'), currentStage: 'not-a-stage' }],
    ['current stage absent from table', { ...snapshotFor('goal'), stages: STAGE_SPECS.slice(1) }],
    ['non-object stage', { ...snapshotFor('goal'), stages: [null] }],
  ]
  for (const [label, snapshot] of malformed) {
    const ctx = makeMockContext({ directory })
    createStageGuard({ loadWorkflow: fakeWorkflow(snapshot).loadWorkflow }).apply(ctx)
    const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), makeDecision())
    const text = noticeText(result)
    assert.equal(result.messages.length, 2, label)
    assert.match(text, /dm_get_status/, label)
    assert.equal(text.includes('dm_submit_stage(stage='), false, label)
    assert.ok(text.length <= DEFAULT_MAX_CHARS, label)
  }
})

test('workspace comes from workingDirectory.get(session), with header.cwd fallback and remote-host guard', async (t) => {
  const directory = await makeTempDir(t)
  await t.test('workingDirectory.get is authoritative', async () => {
    const ctx = makeMockContext({ directory })
    const agent = makeAgent('Z:\\definitely-not-the-session-directory')
    const text = await buildStageBoundary(agent, ctx, { loadWorkflow: async () => { throw new Error('must not load') } })
    assert.match(text, /尚未初始化/)
    assert.equal(ctx.calls.serviceGet, 1)
    assert.equal(ctx.calls.serviceHost, 1)
  })
  await t.test('header.cwd is used when service lookup or projection fails', async () => {
    const ctx1 = makeMockContext({})
    const ctx2 = makeMockContext({ directory, throwGet: true })
    for (const ctx of [ctx1, ctx2]) {
      const agent = makeAgent(directory)
      const text = await buildStageBoundary(agent, ctx, { loadWorkflow: async () => { throw new Error('must not load') } })
      assert.match(text, /尚未初始化/)
    }
  })
  await t.test('missing or relative cwd yields workspace diagnostic', async () => {
    for (const cwd of [undefined, '', 'relative/workspace']) {
      const ctx = makeMockContext({})
      let loaded = 0
      const agent = { session: { header: cwd === undefined ? {} : { cwd } }, inject() {} }
      const text = await buildStageBoundary(agent, ctx, { loadWorkflow: async () => { loaded += 1; throw new Error('no') } })
      assert.match(text, /无法确定当前 workspace 的绝对路径/)
      assert.match(text, /dm_get_status/)
      assert.match(text, /不要执行后续阶段\/不要手改状态/)
      assert.equal(loaded, 0)
    }
  })
  await t.test('non-local execution host is not read from the local filesystem', async () => {
    const ctx = makeMockContext({ directory, host: { id: 'remote-host-fixture', cwd: '/remote/workspace' } })
    let loaded = 0
    const text = await buildStageBoundary(makeAgent(directory), ctx, { loadWorkflow: async () => { loaded += 1; throw new Error('no') } })
    assert.match(text, /非本地执行主机/)
    assert.match(text, /dm_get_status/)
    assert.match(text, /不要手改状态\/不要跳阶段/)
    assert.ok(text.length <= DEFAULT_MAX_CHARS)
    assert.equal(loaded, 0)
    assert.equal(ctx.calls.serviceGet, 0)
  })
})

test('filesystem hygiene: escaping links, non-files, and oversized state are rejected without loading workflow', async (t) => {
  await t.test('state-directory junction/symlink escaping the workspace', async (t) => {
    const workspace = await makeTempDir(t)
    const outside = await makeTempDir(t)
    const outsideStateDir = path.join(outside, '.dm-workflow')
    await fs.mkdir(outsideStateDir)
    await fs.writeFile(path.join(outsideStateDir, 'state.json'), '{"apiKey":"OUTSIDE_SECRET"}', 'utf8')
    try {
      await fs.symlink(outsideStateDir, path.join(workspace, '.dm-workflow'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP'].includes(error.code)) {
        t.skip(`symlink unavailable in this environment: ${error.code}`)
        return
      }
      throw error
    }
    let loaded = 0
    const text = await buildStageBoundary(makeAgent(workspace), makeMockContext({ directory: workspace }), {
      loadWorkflow: async () => { loaded += 1; throw new Error('must not load') },
    })
    assert.match(text, /阶段状态损坏、无效或疑似被手改/)
    assert.match(text, /dm_get_status/)
    assert.equal(text.includes('OUTSIDE_SECRET'), false)
    assert.equal(loaded, 0)
  })

  await t.test('state.json is a directory', async (t) => {
    const workspace = await makeTempDir(t)
    await fs.mkdir(path.join(workspace, '.dm-workflow', 'state.json'), { recursive: true })
    let loaded = 0
    const text = await buildStageBoundary(makeAgent(workspace), makeMockContext({ directory: workspace }), {
      loadWorkflow: async () => { loaded += 1; throw new Error('must not load') },
    })
    assert.match(text, /阶段状态损坏、无效或疑似被手改/)
    assert.equal(loaded, 0)
  })

  await t.test('state larger than one MiB', async (t) => {
    const workspace = await makeTempDir(t)
    await fs.mkdir(path.join(workspace, '.dm-workflow'))
    await fs.writeFile(path.join(workspace, '.dm-workflow', 'state.json'), Buffer.alloc(1024 * 1024 + 1, 0x20))
    let loaded = 0
    const text = await buildStageBoundary(makeAgent(workspace), makeMockContext({ directory: workspace }), {
      loadWorkflow: async () => { loaded += 1; throw new Error('must not load') },
    })
    assert.match(text, /阶段状态损坏、无效或疑似被手改/)
    assert.equal(loaded, 0)
  })
})

for (const spec of STAGE_SPECS) {
  test(`in_progress ${spec.id}: only that stage is current, with its artifact and required fields`, async (t) => {
    const directory = await makeStateWorkspace(t)
    const ctx = makeMockContext({ directory })
    const snapshot = deepFreeze(snapshotFor(spec.id, { workspace: directory }))
    const fake = fakeWorkflow(snapshot)
    createStageGuard({ loadWorkflow: fake.loadWorkflow }).apply(ctx)
    const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), makeDecision())
    const text = noticeText(result)
    const others = STAGE_SPECS.filter((stage) => stage.id !== spec.id)

    assert.match(text, /【dm-stage-guard｜当前阶段边界】/)
    assert.ok(text.includes('项目："鸢尾花分类项目"'))
    assert.ok(text.includes(`当前阶段：order=${spec.order}｜id=${spec.id}｜title=${spec.title}`))
    assert.ok(text.includes(`当前必须生成的工件：${spec.artifactPath}`))
    assert.ok(text.includes(`该工件的必需字段：${spec.required.join(', ')}`))
    assert.ok(text.includes('导航摘要，权威校验以 dm_submit_stage 返回为准'))
    assert.ok(text.includes('当前阶段允许的真实计算：'))
    assert.ok(text.includes('Python/Shell'))
    assert.ok(text.includes(`当前唯一允许推进工具的调用：dm_submit_stage(stage="${spec.id}")`))
    assert.ok(text.includes('禁止 dm_submit_stage 其他阶段'))
    assert.ok(text.includes('禁止修改 .dm-workflow/state.json'))
    assert.ok(text.includes('不得伪造结果、指标或路径'))
    assert.ok(text.includes('其他工具仍可用'))
    assert.ok(text.includes('结构化 VALIDATION_FAILED'))
    assert.ok(text.includes('再次调用 dm_get_status'))
    assert.ok(text.length <= DEFAULT_MAX_CHARS)
    for (const other of others) {
      assert.equal(text.includes(`dm_submit_stage(stage="${other.id}")`), false, `must not authorize ${other.id}`)
      assert.equal(text.includes(other.artifactPath), false, `must not advertise ${other.id}'s artifact`)
    }
    assert.equal(result.messages.length, 2)
    assert.deepEqual(fake.calls.snapshot, [directory])
  })
}

test('authoritative snapshot metadata overrides display-only navigation hints', async (t) => {
  const directory = await makeStateWorkspace(t)
  const base = snapshotFor('goal', { title: '权威项目标题' })
  const snapshot = {
    ...base,
    stages: base.stages.map((stage) => stage.order !== 1 ? stage : {
      ...stage,
    title: '权威阶段标题',
    artifact: 'custom_goal.json',
    artifactPath: '.dm-workflow/artifacts/authoritative-goal.json',
      requiredFields: ['alphaField', 'betaField'],
    }),
  }
  const text = await buildStageBoundary(makeAgent(directory), makeMockContext({ directory }), {
    loadWorkflow: fakeWorkflow(deepFreeze(snapshot)).loadWorkflow,
  })
  assert.ok(text.includes('项目："权威项目标题"'))
  assert.ok(text.includes('title=权威阶段标题'))
  assert.ok(text.includes('当前必须生成的工件：.dm-workflow/artifacts/authoritative-goal.json'))
  assert.ok(text.includes('该工件的必需字段：alphaField, betaField'))
  assert.equal(text.includes('01_goal.json'), false)
  assert.equal(text.includes('该工件的必需字段：objective'), false)
  assert.ok(text.includes('dm_submit_stage(stage="goal")'))
})

test('completed: read-only delivery summary, no further stage submissions unless a new project is created', async (t) => {
  const directory = await makeStateWorkspace(t)
  const ctx = makeMockContext({ directory })
  const snapshot = deepFreeze(snapshotFor('completed', { title: '已验收项目' }))
  createStageGuard({ loadWorkflow: fakeWorkflow(snapshot).loadWorkflow }).apply(ctx)
  const result = await dispatchPreStep(ctx, makePayload(makeAgent(directory)), makeDecision())
  const text = noticeText(result)
  assert.match(text, /【dm-stage-guard｜交付已完成】/)
  assert.ok(text.includes('项目："已验收项目"'))
  assert.ok(text.includes('completed'))
  assert.ok(text.includes('只读交付'))
  assert.ok(text.includes('先调用 dm_get_status'))
  assert.ok(text.includes('总结业务结论、复现步骤与后续建议'))
  assert.ok(text.includes('不得再调用 dm_submit_stage 提交任何阶段'))
  assert.ok(text.includes('新 workspace 新建项目并完成初始化'))
  assert.ok(text.includes('禁止修改 .dm-workflow/state.json'))
  assert.equal(text.includes('dm_submit_stage(stage='), false)
  assert.equal(text.includes('VALIDATION_FAILED'), false)
  assert.equal(text.includes('.dm-workflow/artifacts/'), false)
  assert.ok(text.length <= DEFAULT_MAX_CHARS)
})

test('long project titles and metadata are clipped while commands and the dynamic title stay readable', async (t) => {
  const directory = await makeStateWorkspace(t)
  const longTitle = '长项目标题\u0000\u202e\n'.repeat(4000)
  const longStage = {
    id: 'goal',
    order: 1,
    title: '阶段标题'.repeat(4000),
    artifactPath: '.dm-workflow/artifacts/' + 'a'.repeat(12000) + '.json',
    requiredFields: Array.from({ length: 500 }, (_, index) => `field_${index}_` + 'r'.repeat(1000)),
    status: 'in_progress',
  }
  const snapshot = snapshotFor('goal', { title: longTitle, stages: [longStage] })
  const text = await buildStageBoundary(makeAgent(directory), makeMockContext({ directory }), {
    loadWorkflow: fakeWorkflow(snapshot).loadWorkflow,
  })
  assert.ok(text.length <= DEFAULT_MAX_CHARS, `got ${text.length}`)
  assert.match(text, /项目："长项目标题 长项目标题[^\n]*…"/)
  assert.ok(text.includes('当前必须生成的工件：.dm-workflow/artifacts/aaaa'))
  assert.ok(text.includes('…\n该工件的必需字段：field_0_'))
  assert.ok(text.includes('该工件的必需字段：') && text.includes('…（导航摘要'))
  assert.ok(text.includes('dm_submit_stage(stage="goal")'))
  assert.ok(text.includes('VALIDATION_FAILED'))
  assert.ok(text.includes('dm_get_status'))
  assert.equal(text.includes('\u0000'), false)
  assert.equal(text.includes('\u202e'), false)

  const tighter = await buildStageBoundary(makeAgent(directory), makeMockContext({ directory }), {
    loadWorkflow: fakeWorkflow(snapshot).loadWorkflow,
    maxChars: 300,
  })
  assert.ok(tighter.length <= 300, `got ${tighter.length}`)
  assert.ok(tighter.endsWith('…'))
})

test('secret-like values are redacted and unrelated state/snapshot fields never enter the notice', async (t) => {
  const directory = await makeStateWorkspace(t, JSON.stringify({
    title: 'RAW_STATE_SECRET',
    accessToken: 'RAW_STATE_TOKEN_SECRET',
    env: { OPENAI_API_KEY: 'RAW_STATE_ENV_SECRET' },
  }))
  const snapshot = snapshotFor('goal', {
    title: '正常项目标题',
    apiKey: 'SNAPSHOT_API_KEY_SECRET',
    accessToken: 'SNAPSHOT_TOKEN_SECRET',
    credentials: { password: 'SNAPSHOT_PASSWORD_SECRET' },
    nextAction: { note: 'SNAPSHOT_NEXT_ACTION_SECRET' },
  })
  const text = await buildStageBoundary(makeAgent(directory), makeMockContext({ directory }), {
    loadWorkflow: fakeWorkflow(snapshot).loadWorkflow,
  })
  for (const leaked of [
    'RAW_STATE_SECRET', 'RAW_STATE_TOKEN_SECRET', 'RAW_STATE_ENV_SECRET',
    'SNAPSHOT_API_KEY_SECRET', 'SNAPSHOT_TOKEN_SECRET', 'SNAPSHOT_PASSWORD_SECRET', 'SNAPSHOT_NEXT_ACTION_SECRET',
  ]) {
    assert.equal(text.includes(leaked), false, `leaked ${leaked}`)
  }
  assert.ok(text.includes('正常项目标题'))
  assert.ok(text.length <= DEFAULT_MAX_CHARS)

  const redactionCases = [
    ['正常项目标题 apiKey=abc123secret', 'abc123secret', 'apiKey=[已脱敏]'],
    ['正常项目标题 ' + ['sk', 'FAKE_TITLE_SECRET_1234567890'].join('-'), 'FAKE_TITLE_SECRET', '[已脱敏]'],
    ['正常项目标题 password: hunter2-secret', 'hunter2-secret', 'password: [已脱敏]'],
    ['正常项目标题 Bearer abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx', 'Bearer [已脱敏]'],
    ['正常项目标题 密码：中文口令秘密', '中文口令秘密', '密码：[已脱敏]'],
  ]
  for (const [title, secret, redacted] of redactionCases) {
    const notice = await buildStageBoundary(makeAgent(directory), makeMockContext({ directory }), {
      loadWorkflow: fakeWorkflow(snapshotFor('goal', { title })).loadWorkflow,
    })
    assert.equal(notice.includes(secret), false, `leaked ${secret}`)
    assert.ok(notice.includes('正常项目标题'), title)
    assert.ok(notice.includes(redacted), title)
  }
})

test('repeated steps append exactly one fresh notice each, never call agent.inject, and keep state read-only', async (t) => {
  const raw = JSON.stringify({ title: '只读项目', apiKey: 'FILE_SECRET_MUST_NOT_LEAK' })
  const directory = await makeStateWorkspace(t, raw)
  const ctx = makeMockContext({ directory })
  const fake = fakeWorkflow(deepFreeze(snapshotFor('eda', { title: '只读项目' })))
  createStageGuard({ loadWorkflow: fake.loadWorkflow }).apply(ctx)
  const agent = makeAgent(directory)
  const baseMessages = Object.freeze([existingMessage('m1'), existingMessage('m2')])
  const seenIds = new Set()

  for (let step = 1; step <= 3; step += 1) {
    const terminal = deepFreeze(makeDecision(baseMessages, { startsRequestSeries: step === 1 }))
    const result = await dispatchPreStep(ctx, makePayload(agent, baseMessages), terminal)
    assert.equal(result.messages.length, baseMessages.length + 1)
    const notice = noticeOf(result)
    assert.equal(notice.id.length > 0, true)
    assert.equal(seenIds.has(notice.id), false)
    seenIds.add(notice.id)
    assert.equal(notice.source.kind, 'dm-stage-guard')
    assert.equal(result.messages.slice(0, -1).every((message, index) => message === baseMessages[index]), true)
    assert.equal(terminal.messages.length, baseMessages.length)
    assert.equal(result.startsRequestSeries, step === 1)
    assert.match(noticeText(result), /当前阶段：order=2｜id=eda｜title=探索性数据分析/)
    assert.equal(noticeText(result).includes('FILE_SECRET_MUST_NOT_LEAK'), false)
  }
  assert.equal(agent.calls.inject, 0)
  assert.equal(ctx.hooks.length, 1)
  assert.deepEqual(fake.calls.snapshot, [directory, directory, directory])
  assert.equal(await fs.readFile(path.join(directory, '.dm-workflow', 'state.json'), 'utf8'), raw)
  assert.deepEqual(await fs.readdir(path.join(directory, '.dm-workflow')), ['state.json'])
})

test('createBoundaryMessage returns an immutable identified user-context notice', () => {
  const message = createBoundaryMessage('boundary text', '短摘要', 'fixture-id')
  assert.deepEqual(message, {
    id: 'fixture-id',
    role: 'user',
    content: [{ type: 'text', text: 'boundary text' }],
    source: { kind: 'dm-stage-guard', form: 'notice', summary: '短摘要' },
  })
  assert.equal(Object.isFrozen(message), true)
  assert.equal(Object.isFrozen(message.content), true)
  assert.equal(Object.isFrozen(message.content[0]), true)
  assert.equal(Object.isFrozen(message.source), true)
  assert.equal(createBoundaryMessage('x', 'summary'.repeat(100)).source.summary.length <= 120, true)
})

test('real Cordis fiber owns the listener and disposes it on unload', async (t) => {
  let cordisEntry
  try {
    const toolsManifest = fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh-tools/package.json', import.meta.url))
    const requireFromTools = createRequire(realpathSync(toolsManifest))
    cordisEntry = requireFromTools.resolve('@deepseek-ai/cordis')
  } catch (error) {
    t.skip(`installed Cordis peer unavailable: ${error.code ?? error.message}`)
    return
  }
  const { Context } = await import(pathToFileURL(cordisEntry).href)
  const directory = await makeTempDir(t)
  const ctx = new Context()
  const guardModule = await import('../packages/dm-stage-guard/index.js')
  const fiber = ctx.plugin(guardModule)
  await fiber

  const agent = makeAgent(directory)
  const payload = makePayload(agent, [])
  const terminal = deepFreeze(makeDecision([], { startsRequestSeries: true }))
  const result = await ctx.waterfall('agent/pre-step', payload, async () => terminal)
  assert.notEqual(result, terminal)
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].source.kind, 'dm-stage-guard')
  assert.match(result.messages[0].content[0].text, /尚未初始化：先 dm_init_project/)
  assert.equal(result.messages[0].role, 'user')
  assert.equal(result.messages[0].source.form, 'notice')
  assert.equal(agent.calls.inject, 0)

  await fiber.dispose()
  const afterUnload = await ctx.waterfall('agent/pre-step', payload, async () => terminal)
  assert.equal(afterUnload, terminal, 'the Cordis-owned listener is removed with the plugin fiber')
})

test('default lazy loader integrates with the real dm-workflow snapshot and leaves state byte-identical', async (t) => {
  let workflow
  try {
    workflow = await import('../packages/dm-workflow/index.js')
  } catch (error) {
    t.skip(`dm-workflow sibling unavailable: ${error.code ?? error.message}`)
    return
  }
  const directory = await makeTempDir(t)
  const agent = makeAgent(directory)
  const ctx = makeMockContext({ directory })

  const beforeInit = await buildStageBoundary(agent, ctx)
  assert.match(beforeInit, /尚未初始化：先 dm_init_project/)

  const initialized = await workflow.initProject({ workspace: directory, title: '真实联调项目' })
  assert.equal(initialized.ok, true, JSON.stringify(initialized))
  const snapshot = await workflow.getGuardSnapshot(directory)
  assert.equal(snapshot.ok, true)
  // The live snapshot mirrors getStatus() and currently adds id/required;
  // the positional shape without id/required is also covered by the mocks.
  assert.equal(snapshot.stageOrder[0], 'goal')
  assert.equal(snapshot.stages[0].id, 'goal')
  assert.ok(Array.isArray(snapshot.stages[0].required))
  assert.ok(Array.isArray(snapshot.stages[0].requiredFields))

  const statePath = path.join(directory, '.dm-workflow', 'state.json')
  const stateBefore = await fs.readFile(statePath, 'utf8')
  const text = await buildStageBoundary(agent, ctx)
  assert.ok(text.includes('项目："真实联调项目"'))
  assert.ok(text.includes('当前阶段：order=1｜id=goal｜title=目标定义'))
  assert.ok(text.includes(`当前必须生成的工件：${snapshot.stages[0].artifactPath}`))
  assert.ok(text.includes(`该工件的必需字段：${snapshot.stages[0].requiredFields.join(', ')}`))
  assert.ok(text.includes('dm_submit_stage(stage="goal")'))
  assert.ok(text.includes('VALIDATION_FAILED'))
  assert.ok(text.includes('dm_get_status'))
  assert.ok(text.length <= DEFAULT_MAX_CHARS)
  assert.equal(await fs.readFile(statePath, 'utf8'), stateBefore, 'guard reads state but never rewrites it')

  const tampered = JSON.stringify({ schemaVersion: 999, title: 'TAMPER_SECRET_TEXT', currentStage: 'delivery' })
  await fs.writeFile(statePath, tampered, 'utf8')
  const corruptNotice = await buildStageBoundary(agent, ctx)
  assert.match(corruptNotice, /阶段状态损坏、无效或疑似被手改/)
  assert.match(corruptNotice, /dm_get_status/)
  assert.equal(corruptNotice.includes('TAMPER_SECRET_TEXT'), false)
  assert.equal(corruptNotice.includes('dm_submit_stage(stage='), false)
  assert.equal(await fs.readFile(statePath, 'utf8'), tampered, 'guard does not repair or overwrite corrupt state')
})
