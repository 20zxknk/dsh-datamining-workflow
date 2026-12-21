import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ARTIFACTS_RELATIVE_DIR,
  HISTORY_LIMIT,
  STAGE_DEFINITIONS,
  STAGE_IDS,
  STAGES,
  STATE_RELATIVE_PATH,
  getGuardSnapshot,
  getMetricDirection,
  getNextStage,
  getStatus,
  initProject,
  readState,
  resolveStage,
  submitStage,
  validateStageArtifact,
} from '../packages/dm-workflow/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tempRoots = [];

after(async () => {
  await Promise.all(tempRoots.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix = 'dm-workflow-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeText(workspace, relative, text) {
  const target = path.join(workspace, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text, 'utf8');
  return target;
}

async function writeJson(workspace, relative, value) {
  return writeText(workspace, relative, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeRawArtifact(workspace, stage, text) {
  return writeText(workspace, STAGE_DEFINITIONS[stage].artifactPath, text);
}

async function putArtifact(workspace, stage, artifact) {
  return writeJson(workspace, STAGE_DEFINITIONS[stage].artifactPath, artifact);
}

const REPORT_TEXT = '# Customer churn modeling report\n\n'
  + 'The project compares a logistic-regression baseline with tree-based candidates using stratified cross-validation. '
  + 'Preprocessing is fitted on training folds only. The held-out test set is evaluated once after model selection. '
  + 'The report documents metrics, limitations, data provenance, and exact commands needed to reproduce the fitted pipeline. '
  + 'It also records the random seed and the fixed list of selected features.\n';

async function supportWorkspace() {
  const workspace = await tempDir();
  await writeText(workspace, 'data/raw.csv', 'customer_id,age,income,churn\n1,31,54000,0\n2,45,82000,1\n3,29,61000,0\n');
  await writeText(workspace, 'data/prepared.csv', 'age,income,churn\n31,54000,0\n45,82000,1\n');
  await writeText(workspace, 'models/best.pkl', 'synthetic model payload');
  await writeText(workspace, 'scripts/train.py', 'print("train model")\n');
  await writeText(workspace, 'reports/report.md', REPORT_TEXT);
  return workspace;
}

function baseArtifact(stage) {
  switch (stage) {
    case 'goal':
      return {
        objective: 'Predict customer churn so retention outreach can target at-risk customers.',
        problemType: 'classification',
        primaryMetric: 'accuracy',
        successCriteria: 'Achieve accuracy of at least 0.85 on the held-out test set.',
        targetColumn: 'churn',
        stakeholders: ['retention team'],
        scope: 'One year of subscription customers',
        summary: 'Define the churn classification objective.',
      };
    case 'eda':
      return {
        datasetPath: 'data/raw.csv',
        rowCount: 1000,
        columnCount: 12,
        targetColumn: 'churn',
        missingRate: { age: 0.02, income: 0.05, churn: 0 },
        dtypes: { age: 'float64', income: 'float64', churn: 'int64' },
        leakageCandidates: ['customer_id'],
        classBalance: { churn: { 0: 0.73, 1: 0.27 } },
      };
    case 'preparation':
      return {
        targetColumn: 'churn',
        featureCount: 10,
        trainRows: 700,
        validationRows: 200,
        rowCount: 1000,
        missingStrategy: 'Median imputation fitted on training folds only',
        encoding: ['one-hot', 'ordinal'],
        scaling: 'standardization fitted on training folds',
        featureEngineering: ['tenure_years', 'charge_ratio'],
        leakageChecks: ['Fit the imputer, encoder, and scaler on training folds only.'],
        fitOnTrainOnly: true,
        outputDatasetPath: 'data/prepared.csv',
        summary: 'Build a leakage-safe feature pipeline.',
        extraNote: 'Unknown explanatory fields are allowed.',
      };
    case 'modeling':
      return {
        validationStrategy: '5-fold stratified cross-validation',
        folds: 5,
        baselineModel: 'LogisticRegression',
        candidateModels: ['RandomForest', 'GradientBoosting'],
        primaryMetric: 'accuracy',
        baselineScore: 0.82,
        bestScore: 0.88,
        bestModel: 'RandomForest',
        comparison: [
          { model: 'LogisticRegression', metric: 'accuracy', score: 0.82 },
          { model: 'RandomForest', metric: 'accuracy', score: 0.88 },
          { model: 'GradientBoosting', metric: 'accuracy', score: 0.86 },
        ],
        trainRows: 700,
        validationRows: 200,
        testSetUsedForTuning: false,
        summary: 'Random forest improves validation accuracy over the baseline.',
      };
    case 'evaluation':
      return {
        testMetrics: { accuracy: 0.87, precision: 0.84, f1: 0.83 },
        baselineTestScore: 0.81,
        bestModel: 'RandomForest',
        baselineComparison: {
          bestTestScore: 0.87,
          baselineTestScore: 0.81,
          note: 'The selected model is six accuracy points above the baseline on test.',
        },
        leakageChecked: true,
        overfittingReviewed: true,
        limitations: ['Only one test split was evaluated.', 'No temporal drift analysis was performed.'],
        reportSections: ['Summary', 'Metrics', 'Limitations', 'Reproducibility'],
        testSetUsedForTuning: false,
        testRows: 100,
        summary: 'Evaluate once on the held-out test split.',
      };
    case 'delivery':
      return {
        reportPath: 'reports/report.md',
        artifacts: ['models/best.pkl', 'scripts/train.py', 'reports/report.md'],
        summary: 'Deliver the validated churn model, training script, and final report.',
        reproducibility: {
          seed: 42,
          command: 'python scripts/train.py',
          environment: 'synthetic local fixture',
        },
      };
    default:
      throw new Error(`unknown base stage ${stage}`);
  }
}

async function workspaceAtStage(stage, title = 'Fixture project') {
  const workspace = await supportWorkspace();
  const initialized = await initProject({ workspace, title });
  assert.equal(initialized.ok, true, JSON.stringify(initialized));
  for (const id of STAGE_IDS.slice(0, STAGE_IDS.indexOf(stage))) {
    await putArtifact(workspace, id, baseArtifact(id));
    const submitted = await submitStage({ workspace, stage: id });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
  }
  return workspace;
}

async function expectValidationFailure(workspace, stage, artifact, expectedField, expectedCode) {
  await putArtifact(workspace, stage, artifact);
  const result = await submitStage({ workspace, stage });
  assert.equal(result.ok, false, `expected rejection for ${expectedField}`);
  assert.equal(result.error.code, 'VALIDATION_FAILED');
  assert.equal(result.error.details.stage, stage);
  assert.ok(Array.isArray(result.error.details.errors) && result.error.details.errors.length > 0);
  for (const error of result.error.details.errors) {
    assert.equal(typeof error.field, 'string');
    assert.equal(typeof error.code, 'string');
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
  }
  const match = result.error.details.errors.find(error => error.field === expectedField);
  assert.ok(match, `missing error for ${expectedField}; got ${JSON.stringify(result.error.details.errors)}`);
  if (expectedCode) assert.equal(match.code, expectedCode, JSON.stringify(match));
  const state = await readState(workspace);
  assert.equal(state.currentStage, stage);
  assert.equal(state.status, 'in_progress');
  assert.equal(state.stages[stage].status, 'in_progress');
  return result;
}

test('init persists schemaVersion 1 and repeated init never overwrites state', async () => {
  const workspace = await tempDir();
  const missing = await getStatus({ workspace });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'PROJECT_NOT_INITIALIZED');
  assert.deepEqual(missing.error.allowedActions, ['dm_init_project']);
  assert.equal(await readState(workspace), null);

  const created = await initProject({ workspace, title: '  Churn study  ' });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.currentStage, 'goal');
  assert.equal(created.status, 'in_progress');
  assert.equal(created.statePath, '.dm-workflow/state.json');
  assert.equal(created.artifactsDir, '.dm-workflow/artifacts');
  assert.equal(created.state.schemaVersion, 1);
  assert.equal(created.state.title, 'Churn study');
  assert.equal(created.state.projectId, created.state.projectId.trim());
  assert.equal(created.state.completedAt, null);
  assert.deepEqual(created.state.history, []);
  assert.deepEqual(Object.keys(created.state.stages), [...STAGE_IDS]);
  for (const def of STAGES) {
    assert.deepEqual(Object.keys(def).sort(), ['artifact', 'artifactPath', 'id', 'order', 'required', 'title']);
    const item = created.state.stages[def.id];
    assert.equal(item.order, def.order);
    assert.equal(item.artifactPath, `.dm-workflow/artifacts/${def.artifact}`);
    assert.equal(item.status, def.id === 'goal' ? 'in_progress' : 'pending');
    assert.equal(item.submittedAt, null);
    assert.equal(item.acceptedAt, null);
  }
  const stateFile = path.join(workspace, STATE_RELATIVE_PATH);
  const firstText = await fs.readFile(stateFile, 'utf8');
  assert.deepEqual(JSON.parse(firstText), created.state);

  const again = await initProject({ workspace, title: 'Overwrite attempt' });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'ALREADY_INITIALIZED');
  assert.equal(again.currentStage, 'goal');
  assert.equal(again.status, 'in_progress');
  assert.equal(again.error.details.currentStage, 'goal');
  assert.equal(again.error.details.status, 'in_progress');
  assert.match(again.error.allowedActions.join(','), /dm_get_status/);
  assert.equal(await fs.readFile(stateFile, 'utf8'), firstText, 'state bytes must remain untouched');
  const reread = await readState(workspace);
  assert.equal(reread.projectId, created.state.projectId);
  assert.equal(reread.title, 'Churn study');

  const emptyTitle = await initProject({ workspace: await tempDir(), title: '   ' });
  assert.equal(emptyTitle.ok, false);
  assert.equal(emptyTitle.error.code, 'INVALID_ARGUMENT');
  assert.equal(emptyTitle.error.details.field, 'title');

  const relativeRuntime = await initProject({ title: 'Default workspace via runtime cwd' }, { cwd: workspace });
  assert.equal(relativeRuntime.error.code, 'ALREADY_INITIALIZED');
});

test('full six-stage flow completes, extracts metrics, returns artifacts, and survives a fresh process read', async () => {
  const workspace = await supportWorkspace();
  const created = await initProject({ workspace, title: 'Full churn flow' });
  assert.equal(created.ok, true);
  for (let index = 0; index < STAGE_IDS.length; index += 1) {
    const stage = STAGE_IDS[index];
    const artifact = baseArtifact(stage);
    await putArtifact(workspace, stage, artifact);
    const result = await submitStage({ workspace, stage, metrics: { bestScore: 999, hacked: true } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.previousStage, stage);
    assert.equal(result.stage, stage);
    assert.equal(result.artifactPath, STAGE_DEFINITIONS[stage].artifactPath);
    assert.equal(result.currentStage, STAGE_IDS[index + 1] ?? 'completed');
    assert.equal(result.nextStage, STAGE_IDS[index + 1] ?? null);
    assert.equal(result.status, index === STAGE_IDS.length - 1 ? 'completed' : 'in_progress');
    assert.equal(result.completed, index === STAGE_IDS.length - 1);
    assert.ok(result.checks.length >= 3);
    assert.ok(result.checks.every(line => typeof line === 'string' && line.length > 0));
    assert.equal(result.artifacts.length, index + 1);
    assert.deepEqual(result.artifacts.map(item => item.stage), STAGE_IDS.slice(0, index + 1));
    assert.equal(result.state.stages[stage].status, 'accepted');
    assert.equal(result.state.stages[stage].artifactPath, STAGE_DEFINITIONS[stage].artifactPath);
    assert.equal(typeof result.state.stages[stage].submittedAt, 'string');
    assert.equal(result.state.stages[stage].acceptedAt, result.state.stages[stage].submittedAt);
    if (artifact.summary !== undefined) assert.equal(result.summary, artifact.summary);
    else assert.equal('summary' in result, false);
    if (stage === 'goal') assert.deepEqual(result.metrics, { problemType: 'classification', primaryMetric: 'accuracy', targetColumn: 'churn', direction: 'higher' });
    if (stage === 'eda') assert.equal(result.metrics.rowCount, 1000);
    if (stage === 'preparation') assert.equal(result.metrics.fitOnTrainOnly, true);
    if (stage === 'modeling') {
      assert.equal(result.metrics.bestScore, 0.88, 'arg-injected metrics must be ignored');
      assert.equal(result.metrics.baselineScore, 0.82);
    }
    if (stage === 'evaluation') {
      assert.equal(result.metrics.testScore, 0.87);
      assert.equal(result.metrics.baselineTestScore, 0.81);
    }
    if (stage === 'delivery') {
      assert.deepEqual(result.deliveryArtifacts, artifact.artifacts);
      assert.equal(result.reportPath, 'reports/report.md');
      assert.equal(result.metrics.reportCharacters, REPORT_TEXT.length);
      assert.ok(result.state.completedAt);
    }
    assert.ok(result.state.stages[stage].checks.length >= 3);
    assert.ok(result.state.stages[stage].metrics);
  }

  const state = await readState(workspace);
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.status, 'completed');
  assert.equal(state.currentStage, 'completed');
  assert.equal(state.completedAt, state.stages.delivery.acceptedAt);
  assert.equal(state.history.length, 6);
  assert.deepEqual(state.history.map(entry => entry.result), Array(6).fill('accepted'));
  assert.deepEqual(state.history.map(entry => entry.sequence), [1, 2, 3, 4, 5, 6]);
  assert.ok(state.stages.goal.metrics && state.stages.evaluation.metrics);
  assert.equal('metrics' in state.stages.goal || state.stages.goal.metrics, true);

  const status = await getStatus({ workspace });
  assert.equal(status.ok, true);
  assert.equal(status.status, 'completed');
  assert.equal(status.completed, true);
  assert.equal(status.currentStage, 'completed');
  assert.equal(status.nextStage, null);
  assert.equal(status.followingStage, null);
  assert.equal(status.nextAction, null);
  assert.deepEqual(status.nextActions, []);
  assert.equal(status.historyCount, 6);
  assert.equal(status.validationRules.stageOrder.length, 6);
  for (const def of STAGES) {
    assert.equal(status.stages[def.id].status, 'accepted');
    assert.equal(status.stages[def.id].artifact, def.artifact);
    assert.equal(status.stages[def.id].artifactExists, true);
    assert.deepEqual(status.stages[def.id].requiredFields, [...def.required]);
  }

  const entries = await fs.readdir(path.join(workspace, '.dm-workflow'));
  assert.deepEqual(entries.filter(name => name.includes('.tmp')), []);
  assert.deepEqual(entries.sort(), ['artifacts', 'state.json']);

  const engineUrl = pathToFileURL(path.join(ROOT, 'packages/dm-workflow/engine.js')).href;
  const script = `const { readState } = await import(${JSON.stringify(engineUrl)}); const s = await readState(${JSON.stringify(workspace)}); console.log(JSON.stringify({status:s.status,currentStage:s.currentStage,history:s.history.length,title:s.title}));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), { status: 'completed', currentStage: 'completed', history: 6, title: 'Full churn flow' });
});

test('numeric and Chinese aliases normalize to canonical stages', async () => {
  assert.equal(resolveStage('goal'), 'goal');
  assert.equal(resolveStage(1), 'goal');
  assert.equal(resolveStage('2'), 'eda');
  assert.equal(resolveStage('探索性数据分析'), 'eda');
  assert.equal(resolveStage('预处理'), 'preparation');
  assert.equal(resolveStage(' 建模 '), 'modeling');
  assert.equal(resolveStage('模型评估'), 'evaluation');
  assert.equal(resolveStage('交付'), 'delivery');
  assert.equal(resolveStage('completed'), null);
  assert.equal(resolveStage('7'), null);
  assert.equal(resolveStage(1.5), null);
  assert.equal(resolveStage({}), null);
  assert.equal(getNextStage('goal'), 'eda');
  assert.equal(getNextStage('delivery'), null);

  const workspace = await workspaceAtStage('goal');
  const invalid = await submitStage({ workspace, stage: 'completed' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'INVALID_STAGE');
  assert.deepEqual(invalid.error.allowedActions, ['goal']);
  const aliases = [[1, 'goal'], ['2', 'eda'], ['数据准备', 'preparation'], [4, 'modeling'], ['评价', 'evaluation'], ['交付', 'delivery']];
  for (const [input, canonical] of aliases) {
    await putArtifact(workspace, canonical, baseArtifact(canonical));
    const result = await submitStage({ workspace, stage: input });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.stage, canonical);
    assert.equal(result.previousStage, canonical);
    assert.equal(result.artifactPath, STAGE_DEFINITIONS[canonical].artifactPath);
  }
  assert.equal((await getStatus({ workspace })).currentStage, 'completed');
});

test('skip, rollback, invalid stage, and post-completion repeat return structured errors with allowedActions', async () => {
  const workspace = await workspaceAtStage('goal');
  await putArtifact(workspace, 'goal', baseArtifact('goal'));
  const before = await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8');

  const skipped = await submitStage({ workspace, stage: 'preparation' });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.error.code, 'STAGE_SKIPPED');
  assert.deepEqual(skipped.error.allowedActions, ['goal']);
  assert.equal(skipped.error.details.expected, 'goal');
  assert.equal(skipped.error.details.currentStage, 'goal');
  assert.equal(skipped.error.details.requestedStage, 'preparation');
  assert.deepEqual(skipped.error.details.blockedBy, { stage: 'goal', status: 'in_progress', order: 1 });
  assert.equal(await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8'), before, 'ordering errors do not mutate state');

  const bad = await submitStage({ workspace, stage: 'not-a-stage' });
  assert.equal(bad.error.code, 'INVALID_STAGE');
  assert.deepEqual(bad.error.allowedActions, ['goal']);

  const acceptedGoal = await submitStage({ workspace, stage: 'goal' });
  assert.equal(acceptedGoal.ok, true);
  const rollback = await submitStage({ workspace, stage: 'goal' });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.error.code, 'STAGE_ALREADY_ACCEPTED');
  assert.deepEqual(rollback.error.allowedActions, ['eda']);
  assert.equal(rollback.error.details.expected, 'eda');
  assert.equal(rollback.error.details.requestedStage, 'goal');
  const numericRollback = await submitStage({ workspace, stage: 1 });
  assert.equal(numericRollback.error.code, 'STAGE_ALREADY_ACCEPTED');

  for (const stage of STAGE_IDS.slice(1)) {
    await putArtifact(workspace, stage, baseArtifact(stage));
    const result = await submitStage({ workspace, stage });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  for (const stage of ['goal', 'delivery', 6]) {
    const repeat = await submitStage({ workspace, stage });
    assert.equal(repeat.ok, false);
    assert.equal(repeat.error.code, 'STAGE_ALREADY_ACCEPTED');
    assert.deepEqual(repeat.error.allowedActions, []);
    assert.equal(repeat.error.details.currentStage, 'completed');
  }
  const status = await getStatus({ workspace });
  assert.equal(status.status, 'completed');
  assert.equal(status.historyCount, 6, 'only accepted submissions are recorded after completion');
});

test('goal validation rejects required, empty, wrong-type, enum, and non-finite values and aggregates errors', async () => {
  const workspace = await workspaceAtStage('goal');
  const before = await readState(workspace);
  const cases = [
    [a => { delete a.objective; }, 'objective', 'REQUIRED'],
    [a => { a.objective = ''; }, 'objective', 'EMPTY'],
    [a => { a.objective = 42; }, 'objective', 'INVALID_TYPE'],
    [a => { a.primaryMetric = '   '; }, 'primaryMetric', 'EMPTY'],
    [a => { a.problemType = 'ranking'; }, 'problemType', 'INVALID_VALUE'],
    [a => { a.problemType = 7; }, 'problemType', 'INVALID_TYPE'],
    [a => { a.successCriteria = ''; }, 'successCriteria', 'EMPTY'],
    [a => { a.successCriteria = 'x'.repeat(2001); }, 'successCriteria', 'TOO_LONG'],
    [a => { a.successCriteria = {}; }, 'successCriteria', 'INVALID_TYPE'],
    [a => { a.targetColumn = ''; }, 'targetColumn', 'REQUIRED'],
  ];
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('goal');
    mutate(artifact);
    await expectValidationFailure(workspace, 'goal', artifact, field, code);
  }
  await expectValidationFailure(workspace, 'goal', {
    objective: '', problemType: 'ranking', primaryMetric: 12, successCriteria: '', targetColumn: 9,
  }, 'objective', 'EMPTY');
  const raw = await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8');
  const afterRejects = JSON.parse(raw);
  const lastErrors = afterRejects.stages.goal.lastFailure.errors;
  for (const field of ['objective', 'problemType', 'primaryMetric', 'successCriteria', 'targetColumn']) {
    assert.ok(lastErrors.some(error => error.field === field), `aggregate should contain ${field}`);
  }
  assert.deepEqual(afterRejects.history.map(entry => entry.result), Array(cases.length + 1).fill('rejected'));
  assert.equal(afterRejects.updatedAt >= before.updatedAt, true);

  const nanArtifact = baseArtifact('goal');
  nanArtifact.successCriteria = Number.NaN;
  const nanResult = await validateStageArtifact('goal', nanArtifact);
  assert.equal(nanResult.valid, false);
  assert.ok(nanResult.errors.some(error => error.field === 'successCriteria' && error.code === 'NOT_FINITE'));
  const infArtifact = baseArtifact('goal');
  infArtifact.successCriteria = Number.POSITIVE_INFINITY;
  assert.equal((await validateStageArtifact('goal', infArtifact)).valid, false);

  for (const [problemType, targetColumn] of [['clustering', ''], ['clustering', null]]) {
    const artifact = { ...baseArtifact('goal'), problemType, targetColumn, successCriteria: 0.9 };
    assert.equal((await validateStageArtifact('goal', artifact)).valid, true, `${problemType}/${targetColumn}`);
  }
  const unsupportedProblem = { ...baseArtifact('goal'), problemType: 'time_series', targetColumn: 'sales' };
  const unsupportedResult = await validateStageArtifact('goal', unsupportedProblem);
  assert.equal(unsupportedResult.valid, false);
  assert.ok(unsupportedResult.errors.some(error => error.field === 'problemType' && error.code === 'INVALID_VALUE'));

  await putArtifact(workspace, 'goal', baseArtifact('goal'));
  const accepted = await submitStage({ workspace, stage: 'goal', metrics: { problemType: 'hacked' } });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.metrics.problemType, 'classification');
  assert.equal(accepted.state.stages.goal.lastFailure, undefined);
  assert.equal(accepted.state.lastRejection, undefined);
  assert.equal(accepted.state.history.at(-1).result, 'accepted');
});

test('eda validation rejects bad counts, missing rates, column structures, types, and rooted paths', async () => {
  const workspace = await workspaceAtStage('eda');
  const cases = [
    [a => { a.rowCount = 0; }, 'rowCount', 'OUT_OF_RANGE'],
    [a => { a.rowCount = 1; }, 'rowCount', 'OUT_OF_RANGE'],
    [a => { a.rowCount = 100.5; }, 'rowCount', 'INVALID_TYPE'],
    [a => { a.columnCount = 0; }, 'columnCount', 'OUT_OF_RANGE'],
    [a => { a.missingRate = { age: 1.01 }; }, 'missingRate.age', 'OUT_OF_RANGE'],
    [a => { a.missingRate = { age: -0.01 }; }, 'missingRate.age', 'OUT_OF_RANGE'],
    [a => { a.missingRate = {}; }, 'missingRate', 'EMPTY'],
    [a => { a.missingRate = []; }, 'missingRate', 'INVALID_TYPE'],
    [a => { delete a.dtypes; }, 'dtypes|columns', 'INVALID_TYPE'],
    [a => { a.dtypes = {}; }, 'dtypes|columns', 'INVALID_TYPE'],
    [a => { a.dtypes = { age: 1 }; }, 'dtypes|columns', 'INVALID_TYPE'],
    [a => { a.leakageCandidates = 'customer_id'; }, 'leakageCandidates', 'INVALID_TYPE'],
    [a => { a.leakageCandidates = [7]; }, 'leakageCandidates[0]', 'INVALID_TYPE'],
    [a => { a.classBalance = 'balanced'; }, 'classBalance', 'INVALID_TYPE'],
    [a => { a.targetColumn = ''; }, 'targetColumn', 'REQUIRED'],
    [a => { a.datasetPath = '../secret.csv'; }, 'datasetPath', 'PATH_TRAVERSAL'],
    [a => { a.datasetPath = 'data/../../secret.csv'; }, 'datasetPath', 'PATH_TRAVERSAL'],
    [a => { a.datasetPath = 'C:/Windows/win.ini'; }, 'datasetPath', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.datasetPath = '/etc/passwd'; }, 'datasetPath', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.datasetPath = '\\\\server\\share\\file.csv'; }, 'datasetPath', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.datasetPath = 'data/missing.csv'; }, 'datasetPath', 'FILE_NOT_FOUND'],
    [a => { a.datasetPath = 'data'; }, 'datasetPath', 'NOT_A_FILE'],
    [a => { a.datasetPath = 'data/raw.csv\0.txt'; }, 'datasetPath', 'PATH_INVALID'],
  ];
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('eda');
    mutate(artifact);
    await expectValidationFailure(workspace, 'eda', artifact, field, code);
  }
  const nanRate = baseArtifact('eda');
  nanRate.rowCount = Number.NaN;
  nanRate.missingRate.age = Number.NaN;
  const state = await readState(workspace);
  const direct = await validateStageArtifact('eda', nanRate, { workspace, state });
  assert.equal(direct.valid, false);
  assert.ok(direct.errors.some(error => error.field === 'rowCount' && error.code === 'NOT_FINITE'));
  assert.ok(direct.errors.some(error => error.field === 'missingRate.age' && error.code === 'NOT_FINITE'));
  const nanJson = baseArtifact('eda');
  nanJson.missingRate.age = Number.NaN;
  await expectValidationFailure(workspace, 'eda', nanJson, 'missingRate.age', 'NOT_FINITE');
  const boundary = baseArtifact('eda');
  boundary.missingRate = { age: 0, income: 1 };
  boundary.leakageCandidates = [];
  boundary.columns = [{ name: 'age', dtype: 'float64' }, { name: 'income', type: 'float64' }];
  delete boundary.dtypes;
  assert.equal((await validateStageArtifact('eda', boundary, { workspace })).valid, true);
  const clustering = { ...baseArtifact('eda'), targetColumn: '' };
  assert.equal((await validateStageArtifact('eda', clustering, { workspace, goal: { problemType: 'clustering' } })).valid, true);
});

test('preparation validation enforces leakage-safe fitting, splits, feature metadata, and output file', async () => {
  const workspace = await workspaceAtStage('preparation');
  const cases = [
    [a => { a.fitOnTrainOnly = false; }, 'fitOnTrainOnly', 'MUST_BE_TRUE'],
    [a => { delete a.fitOnTrainOnly; }, 'fitOnTrainOnly', 'MUST_BE_TRUE'],
    [a => { a.fitOnTrainOnly = 'true'; }, 'fitOnTrainOnly', 'MUST_BE_TRUE'],
    [a => { a.leakageChecks = ['Target leakage was reviewed generally.']; }, 'leakageChecks', 'TRAIN_ONLY_DECLARATION_MISSING'],
    [a => { a.leakageChecks = []; }, 'leakageChecks', 'EMPTY'],
    [a => { a.leakageChecks = 'fit on train only'; }, 'leakageChecks', 'INVALID_TYPE'],
    [a => { a.leakageChecks = ['']; }, 'leakageChecks[0]', 'EMPTY'],
    [a => { a.featureCount = 0; }, 'featureCount', 'OUT_OF_RANGE'],
    [a => { a.featureCount = 1.5; }, 'featureCount', 'INVALID_TYPE'],
    [a => { a.trainRows = 0; }, 'trainRows', 'OUT_OF_RANGE'],
    [a => { a.validationRows = 0; }, 'validationRows', 'OUT_OF_RANGE'],
    [a => { a.validationRows = 301; }, 'rowCount', 'INCONSISTENT_SPLIT'],
    [a => { a.missingStrategy = ''; }, 'missingStrategy', 'EMPTY'],
    [a => { a.encoding = []; }, 'encoding', 'EMPTY'],
    [a => { a.scaling = {}; }, 'scaling', 'EMPTY'],
    [a => { a.scaling = 3; }, 'scaling', 'INVALID_TYPE'],
    [a => { a.featureEngineering = {}; }, 'featureEngineering', 'INVALID_TYPE'],
    [a => { a.featureEngineering = ['']; }, 'featureEngineering[0]', 'EMPTY'],
    [a => { a.outputDatasetPath = '../prepared.csv'; }, 'outputDatasetPath', 'PATH_TRAVERSAL'],
    [a => { a.outputDatasetPath = 'C:/prepared.csv'; }, 'outputDatasetPath', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.outputDatasetPath = 'data/missing.csv'; }, 'outputDatasetPath', 'FILE_NOT_FOUND'],
    [a => { a.outputDatasetPath = 'data/empty.csv'; }, 'outputDatasetPath', 'EMPTY_FILE'],
    [a => { a.rowCount = 0; }, 'rowCount', 'OUT_OF_RANGE'],
  ];
  await writeText(workspace, 'data/empty.csv', '');
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('preparation');
    mutate(artifact);
    await expectValidationFailure(workspace, 'preparation', artifact, field, code);
  }
  for (const declaration of [
    '所有预处理只在训练折上拟合，验证折只做变换。',
    { check: 'fitOnTrainOnly', passed: true, detail: 'Scalers and encoders are fitted only on training folds.' },
    'The encoder is fitted on the training split alone.',
    'Preprocessing is performed strictly within the training folds.',
  ]) {
    const artifact = { ...baseArtifact('preparation'), leakageChecks: [declaration] };
    const result = await validateStageArtifact('preparation', artifact, { workspace });
    assert.equal(result.valid, true, JSON.stringify(result.errors));
  }
  const boundary = { ...baseArtifact('preparation'), rowCount: 900, trainRows: 700, validationRows: 200, featureEngineering: [], encoding: 'one-hot', scaling: ['standardize'] };
  assert.equal((await validateStageArtifact('preparation', boundary, { workspace })).valid, true);
});

test('modeling validation enforces folds, metric direction/ranges, comparison consistency, and no test tuning', async () => {
  const workspace = await workspaceAtStage('modeling');
  const cases = [
    [a => { a.folds = 1; }, 'folds', 'OUT_OF_RANGE'],
    [a => { a.folds = 2.5; }, 'folds', 'INVALID_TYPE'],
    [a => { a.validationStrategy = ''; }, 'validationStrategy', 'EMPTY'],
    [a => { a.baselineModel = ''; }, 'baselineModel', 'EMPTY'],
    [a => { a.candidateModels = []; }, 'candidateModels', 'EMPTY'],
    [a => { a.candidateModels = ['LogisticRegression']; }, 'candidateModels', 'NO_DISTINCT_CANDIDATE'],
    [a => { a.candidateModels = ['RandomForest', 3]; }, 'candidateModels[1]', 'INVALID_TYPE'],
    [a => { a.bestScore = 0.8; }, 'bestScore', 'WORSE_THAN_BASELINE'],
    [a => { a.primaryMetric = 'f1'; }, 'primaryMetric', 'MISMATCH'],
    [a => { a.bestModel = 'UnknownModel'; }, 'bestModel', 'NOT_A_CANDIDATE'],
    [a => { delete a.comparison; }, 'comparison', 'REQUIRED'],
    [a => { a.comparison = [a.comparison[0]]; }, 'comparison', 'TOO_FEW_ENTRIES'],
    [a => { a.comparison = [a.comparison[0], { model: 'RandomForest', metric: 'accuracy' }]; }, 'score', 'REQUIRED'],
    [a => { a.comparison = [a.comparison[0], { model: 'RandomForest', metric: 'accuracy', score: 0.9 }]; }, 'comparison', 'SCORE_MISMATCH'],
    [a => { a.comparison = [a.comparison[0], { model: 'GradientBoosting', metric: 'accuracy', score: 0.86 }, { ...a.comparison[1], score: 0.9 }]; }, 'comparison', 'SCORE_MISMATCH'],
    [a => { a.comparison = [{ model: 'LogisticRegression', metric: 'accuracy', score: 0.82 }, { model: 'RandomForest', metric: 'f1', score: 0.88 }]; }, 'comparison', 'MISSING_BEST'],
    [a => { a.baselineScore = 1.2; }, 'baselineScore', 'OUT_OF_RANGE'],
    [a => { a.bestScore = 1.3; a.comparison[1].score = 1.3; }, 'bestScore', 'OUT_OF_RANGE'],
    [a => { a.testSetUsedForTuning = true; }, 'testSetUsedForTuning', 'MUST_BE_FALSE'],
    [a => { delete a.testSetUsedForTuning; }, 'testSetUsedForTuning', 'MUST_BE_FALSE'],
    [a => { a.trainRows = 0; }, 'trainRows', 'OUT_OF_RANGE'],
    [a => { a.validationRows = 0; }, 'validationRows', 'OUT_OF_RANGE'],
    [a => { a.bestModel = 'LogisticRegression'; }, 'bestScore', 'INCONSISTENT_BASELINE'],
  ];
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('modeling');
    mutate(artifact);
    await expectValidationFailure(workspace, 'modeling', artifact, field, code);
  }
  const nanArtifact = baseArtifact('modeling');
  nanArtifact.bestScore = Number.NaN;
  const nanResult = await validateStageArtifact('modeling', nanArtifact, { workspace, state: await readState(workspace) });
  assert.equal(nanResult.valid, false);
  assert.ok(nanResult.errors.some(error => error.field === 'bestScore' && error.code === 'NOT_FINITE'));

  const state = await readState(workspace);
  const equalScore = baseArtifact('modeling');
  equalScore.bestScore = 0.82;
  equalScore.bestModel = 'LogisticRegression';
  equalScore.comparison[1].score = 0.86;
  equalScore.comparison[2].score = 0.84;
  assert.equal((await validateStageArtifact('modeling', equalScore, { workspace, state })).valid, true, 'equal-to-baseline best score is allowed');

  // Use a fresh workspace whose goal and modeling share rmse.
  const rmseWorkspace = await supportWorkspace();
  assert.equal((await initProject({ workspace: rmseWorkspace, title: 'RMSE flow' })).ok, true);
  const rmseGoal = { ...baseArtifact('goal'), problemType: 'regression', primaryMetric: 'rmse', successCriteria: 0.75, targetColumn: 'charges' };
  await putArtifact(rmseWorkspace, 'goal', rmseGoal);
  assert.equal((await submitStage({ workspace: rmseWorkspace, stage: 'goal' })).ok, true);
  const rmseEda = { ...baseArtifact('eda'), targetColumn: 'charges' };
  await putArtifact(rmseWorkspace, 'eda', rmseEda);
  assert.equal((await submitStage({ workspace: rmseWorkspace, stage: 'eda' })).ok, true);
  const rmsePrep = baseArtifact('preparation');
  await putArtifact(rmseWorkspace, 'preparation', rmsePrep);
  assert.equal((await submitStage({ workspace: rmseWorkspace, stage: 'preparation' })).ok, true);
  const rmseModel = baseArtifact('modeling');
  rmseModel.primaryMetric = 'rmse';
  rmseModel.baselineScore = 0.9;
  rmseModel.bestScore = 0.72;
  rmseModel.comparison = [
    { model: 'LogisticRegression', metric: 'rmse', score: 0.9 },
    { model: 'RandomForest', metric: 'rmse', score: 0.72 },
    { model: 'GradientBoosting', metric: 'rmse', score: 0.76 },
  ];
  await expectValidationFailure(rmseWorkspace, 'modeling', { ...rmseModel, bestScore: 0.95, comparison: rmseModel.comparison.map((entry, i) => i === 1 ? { ...entry, score: 0.95 } : entry) }, 'bestScore', 'WORSE_THAN_BASELINE');
  await putArtifact(rmseWorkspace, 'modeling', rmseModel);
  const rmseAccepted = await submitStage({ workspace: rmseWorkspace, stage: 'modeling' });
  assert.equal(rmseAccepted.ok, true, JSON.stringify(rmseAccepted));
  assert.equal(rmseAccepted.metrics.direction, 'lower');
  assert.equal(getMetricDirection('RMSE'), 'lower');
  assert.equal(getMetricDirection('roc_auc'), 'higher');
  assert.equal(getMetricDirection('custom_score'), 'higher');

  const rmseEval = baseArtifact('evaluation');
  rmseEval.testMetrics = { rmse: 0.75 };
  rmseEval.baselineTestScore = 0.88;
  await expectValidationFailure(rmseWorkspace, 'evaluation', { ...rmseEval, testMetrics: { rmse: 0.95 } }, 'testMetrics.rmse', 'WORSE_THAN_BASELINE');
  await putArtifact(rmseWorkspace, 'evaluation', rmseEval);
  const evalAccepted = await submitStage({ workspace: rmseWorkspace, stage: 'evaluation' });
  assert.equal(evalAccepted.ok, true, JSON.stringify(evalAccepted));
  assert.equal(evalAccepted.metrics.direction, 'lower');
});

test('evaluation validation enforces test metric, model identity, review flags, limitations, and no test tuning', async () => {
  const workspace = await workspaceAtStage('evaluation');
  const cases = [
    [a => { a.testMetrics = {}; }, 'testMetrics', 'EMPTY'],
    [a => { a.testMetrics = { rmse: 0.2 }; }, 'testMetrics.accuracy', 'REQUIRED'],
    [a => { a.testMetrics.accuracy = 1.2; }, 'testMetrics.accuracy', 'OUT_OF_RANGE'],
    [a => { a.testMetrics.accuracy = '0.87'; }, 'testMetrics.accuracy', 'INVALID_TYPE'],
    [a => { a.baselineTestScore = 1.1; }, 'baselineTestScore', 'OUT_OF_RANGE'],
    [a => { a.baselineTestScore = -0.1; }, 'baselineTestScore', 'OUT_OF_RANGE'],
    [a => { a.bestModel = 'GradientBoosting'; }, 'bestModel', 'MISMATCH'],
    [a => { a.baselineComparison = {}; }, 'baselineComparison', 'INVALID_TYPE'],
    [a => { a.baselineComparison = '   '; }, 'baselineComparison', 'EMPTY'],
    [a => { a.baselineComparison = ['not enough']; }, 'baselineComparison', 'INVALID_TYPE'],
    [a => { a.leakageChecked = false; }, 'leakageChecked', 'MUST_BE_TRUE'],
    [a => { a.leakageChecked = 'true'; }, 'leakageChecked', 'MUST_BE_TRUE'],
    [a => { a.overfittingReviewed = false; }, 'overfittingReviewed', 'MUST_BE_TRUE'],
    [a => { a.limitations = []; }, 'limitations', 'EMPTY'],
    [a => { a.limitations = [1]; }, 'limitations[0]', 'INVALID_TYPE'],
    [a => { a.limitations = ['']; }, 'limitations[0]', 'EMPTY'],
    [a => { a.reportSections = 'Summary'; }, 'reportSections', 'INVALID_TYPE'],
    [a => { a.testSetUsedForTuning = true; }, 'testSetUsedForTuning', 'MUST_BE_FALSE'],
    [a => { delete a.testSetUsedForTuning; }, 'testSetUsedForTuning', 'MUST_BE_FALSE'],
    [a => { a.testRows = 0; }, 'testRows', 'OUT_OF_RANGE'],
    [a => { delete a.testRows; }, 'testRows', 'REQUIRED'],
    [a => { a.testMetrics.accuracy = 0.8; }, 'testMetrics.accuracy', 'WORSE_THAN_BASELINE'],
  ];
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('evaluation');
    mutate(artifact);
    await expectValidationFailure(workspace, 'evaluation', artifact, field, code);
  }
  const nanArtifact = baseArtifact('evaluation');
  nanArtifact.testMetrics.accuracy = Number.NaN;
  const nanResult = await validateStageArtifact('evaluation', nanArtifact, { workspace, state: await readState(workspace) });
  assert.equal(nanResult.valid, false);
  assert.ok(nanResult.errors.some(error => error.field === 'testMetrics.accuracy' && error.code === 'NOT_FINITE'));
  const baselineNan = baseArtifact('evaluation');
  baselineNan.baselineTestScore = Number.NaN;
  const baselineResult = await validateStageArtifact('evaluation', baselineNan, { workspace, state: await readState(workspace) });
  assert.ok(baselineResult.errors.some(error => error.field === 'baselineTestScore' && error.code === 'NOT_FINITE'));

  const flexible = { ...baseArtifact('evaluation'), baselineComparison: 'The best model improved accuracy from 0.81 to 0.87 on test.' };
  delete flexible.reportSections;
  assert.equal((await validateStageArtifact('evaluation', flexible, { workspace, state: await readState(workspace) })).valid, true);
});

test('delivery validation requires a real report, model/script/report artifacts, workspace confinement, and no state leakage', async () => {
  const workspace = await workspaceAtStage('delivery');
  await writeText(workspace, 'reports/empty.md', '');
  await writeText(workspace, 'reports/blank.md', '  \n\t ');
  const cases = [
    [a => { a.reportPath = ''; }, 'reportPath', 'EMPTY'],
    [a => { a.reportPath = '../outside.md'; }, 'reportPath', 'PATH_TRAVERSAL'],
    [a => { a.reportPath = 'reports/../../outside.md'; }, 'reportPath', 'PATH_TRAVERSAL'],
    [a => { a.reportPath = 'C:/reports/report.md'; }, 'reportPath', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.reportPath = 'reports/missing.md'; }, 'reportPath', 'FILE_NOT_FOUND'],
    [a => { a.reportPath = 'reports/empty.md'; }, 'reportPath', 'EMPTY_FILE'],
    [a => { a.reportPath = 'reports/blank.md'; }, 'reportPath', 'EMPTY_FILE'],
    [a => { a.reportPath = '.dm-workflow/state.json'; }, 'reportPath', 'STATE_FILE_FORBIDDEN'],
    [a => { a.reportPath = 'reports'; }, 'reportPath', 'NOT_A_FILE'],
    [a => { a.artifacts = []; }, 'artifacts', 'EMPTY'],
    [a => { a.artifacts = 'models/best.pkl'; }, 'artifacts', 'INVALID_TYPE'],
    [a => { a.artifacts = ['models/best.pkl', 'scripts/train.py']; }, 'artifacts', 'REPORT_ARTIFACT_MISSING'],
    [a => { a.artifacts = ['scripts/train.py', 'reports/report.md']; }, 'artifacts', 'MODEL_ARTIFACT_MISSING'],
    [a => { a.artifacts = ['models/best.pkl', 'reports/report.md']; }, 'artifacts', 'SCRIPT_ARTIFACT_MISSING'],
    [a => { a.artifacts = ['models/best.pkl', 'scripts/train.py', 'reports/missing.md']; a.reportPath = 'reports/report.md'; a.artifacts.push('reports/report.md'); }, 'artifacts[2]', 'FILE_NOT_FOUND'],
    [a => { a.artifacts.push('../outside.pkl'); }, 'artifacts[3]', 'PATH_TRAVERSAL'],
    [a => { a.artifacts.push('C:/outside.pkl'); }, 'artifacts[3]', 'ABSOLUTE_PATH_NOT_ALLOWED'],
    [a => { a.artifacts.push('.dm-workflow/state.json'); }, 'artifacts[3]', 'STATE_FILE_FORBIDDEN'],
    [a => { a.summary = ''; }, 'summary', 'EMPTY'],
    [a => { delete a.summary; }, 'summary', 'REQUIRED'],
    [a => { a.reproducibility = {}; }, 'reproducibility', 'INVALID_TYPE'],
    [a => { a.reproducibility = []; }, 'reproducibility', 'INVALID_TYPE'],
    [a => { a.reproducibility = '   '; }, 'reproducibility', 'EMPTY'],
    [a => { a.reproducibility = 42; }, 'reproducibility', 'INVALID_TYPE'],
  ];
  for (const [mutate, field, code] of cases) {
    const artifact = baseArtifact('delivery');
    mutate(artifact);
    await expectValidationFailure(workspace, 'delivery', artifact, field, code);
  }

  const outsideDir = await tempDir('dm-workflow-outside-');
  const outsideReport = await writeText(outsideDir, 'outside.md', 'Outside report content long enough for inspection. '.repeat(10));
  const linkPath = path.join(workspace, 'reports', 'outside-link.md');
  let symlinkAvailable = true;
  try {
    await fs.symlink(outsideReport, linkPath, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) symlinkAvailable = false;
    else throw error;
  }
  if (symlinkAvailable) {
    await expectValidationFailure(workspace, 'delivery', { ...baseArtifact('delivery'), reportPath: 'reports/outside-link.md' }, 'reportPath', 'PATH_OUTSIDE_WORKSPACE');
    const linkArtifact = { ...baseArtifact('delivery'), artifacts: ['models/best.pkl', 'scripts/train.py', 'reports/report.md', 'reports/outside-link.md'] };
    await expectValidationFailure(workspace, 'delivery', linkArtifact, 'artifacts[3]', 'PATH_OUTSIDE_WORKSPACE');
  }
  const boundary = { ...baseArtifact('delivery'), reproducibility: ['seed=42', 'python scripts/train.py'], artifacts: ['./models/best.pkl', 'scripts/train.py', './reports/report.md'] };
  const boundaryResult = await validateStageArtifact('delivery', boundary, { workspace, state: await readState(workspace) });
  assert.equal(boundaryResult.valid, true, JSON.stringify(boundaryResult.errors));
  assert.equal(boundaryResult.metrics.artifactCount, 3);
  assert.equal(boundaryResult.summary, baseArtifact('delivery').summary);
  await writeText(workspace, 'weights/final.pt', 'synthetic PyTorch checkpoint');
  await writeText(workspace, 'notebooks/analysis.ipynb', '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}');
  const heuristicArtifact = {
    ...baseArtifact('delivery'),
    artifacts: ['weights/final.pt', 'notebooks/analysis.ipynb', 'reports/report.md'],
  };
  const heuristicResult = await validateStageArtifact('delivery', heuristicArtifact, { workspace, state: await readState(workspace) });
  assert.equal(heuristicResult.valid, true, JSON.stringify(heuristicResult.errors));
});

test('every required field of every stage is rejected when absent', async () => {
  for (const stage of STAGE_IDS) {
    const workspace = await workspaceAtStage(stage);
    const def = STAGE_DEFINITIONS[stage];
    for (const field of def.required) {
      const artifact = baseArtifact(stage);
      let expectedField = field;
      if (stage === 'eda' && field === 'dtypes|columns') {
        delete artifact.dtypes;
        delete artifact.columns;
        expectedField = 'dtypes|columns';
      } else {
        delete artifact[field];
      }
      await putArtifact(workspace, stage, artifact);
      const result = await submitStage({ workspace, stage });
      assert.equal(result.ok, false, `${stage}.${field} should be required`);
      assert.equal(result.error.code, 'VALIDATION_FAILED', `${stage}.${field}`);
      assert.ok(result.error.details.errors.some(error => error.field === expectedField), `${stage}.${field}: ${JSON.stringify(result.error.details.errors)}`);
      const state = await readState(workspace);
      assert.equal(state.currentStage, stage, `${stage}.${field} must not advance`);
      assert.equal(state.stages[stage].status, 'in_progress');
    }
    const state = await readState(workspace);
    assert.equal(state.history.length, STAGE_IDS.indexOf(stage) + def.required.length);
    assert.ok(state.history.slice(-def.required.length).every(entry => entry.result === 'rejected' && entry.stage === stage));
    assert.equal(state.stages[stage].lastFailure.errorCount, state.stages[stage].lastFailure.errors.length);
    await putArtifact(workspace, stage, baseArtifact(stage));
    const accepted = await submitStage({ workspace, stage });
    assert.equal(accepted.ok, true, `${stage} valid artifact after rejections: ${JSON.stringify(accepted)}`);
  }
});

test('missing artifacts, malformed JSON, invalid top-level JSON values, and escaping artifact symlinks are structured', async () => {
  const workspace = await workspaceAtStage('goal');
  const before = await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8');
  const missing = await submitStage({ workspace, stage: 'goal' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'MISSING_ARTIFACT');
  assert.equal(missing.error.details.stage, 'goal');
  assert.equal(missing.error.details.artifactPath, '.dm-workflow/artifacts/01_goal.json');
  assert.equal(await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8'), before);

  await writeRawArtifact(workspace, 'goal', '{"objective": ');
  const bad = await submitStage({ workspace, stage: 'goal' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'ARTIFACT_INVALID_JSON');
  assert.equal(bad.error.details.stage, 'goal');
  assert.equal(typeof bad.error.details.reason, 'string');
  assert.equal(await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8'), before);

  await writeRawArtifact(workspace, 'goal', 'null');
  const primitive = await submitStage({ workspace, stage: 'goal' });
  assert.equal(primitive.ok, false);
  assert.equal(primitive.error.code, 'VALIDATION_FAILED');
  assert.equal(primitive.error.details.errors[0].field, '$');
  assert.equal((await readState(workspace)).currentStage, 'goal');

  const outsideDir = await tempDir('dm-workflow-outside-artifact-');
  const outsideJson = await writeText(outsideDir, 'goal.json', JSON.stringify(baseArtifact('goal')));
  const fixed = path.join(workspace, STAGE_DEFINITIONS.goal.artifactPath);
  await fs.rm(fixed, { force: true });
  let linked = true;
  try {
    await fs.symlink(outsideJson, fixed, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) linked = false;
    else throw error;
  }
  if (linked) {
    const escaped = await submitStage({ workspace, stage: 'goal' });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.error.code, 'PATH_OUTSIDE_WORKSPACE');
    assert.equal(escaped.error.details.stage, 'goal');
  }
  // A BOM-prefixed valid artifact should still be accepted.
  await fs.rm(fixed, { force: true });
  await writeRawArtifact(workspace, 'goal', `\uFEFF${JSON.stringify(baseArtifact('goal'))}`);
  const bom = await submitStage({ workspace, stage: 'goal' });
  assert.equal(bom.ok, true, JSON.stringify(bom));
});

test('invalid workspaces and malformed state produce structured errors without raw throws', async () => {
  assert.equal((await initProject({ workspace: 5 })).error.code, 'INVALID_WORKSPACE');
  assert.equal((await initProject({ workspace: '' })).error.code, 'INVALID_WORKSPACE');
  assert.equal((await getStatus({ workspace: null })).error.code, 'INVALID_WORKSPACE');
  assert.equal((await submitStage({ workspace: [] , stage: 'goal' })).error.code, 'INVALID_WORKSPACE');
  const plainFile = await tempDir();
  await writeText(plainFile, 'not-a-directory.txt', 'x');
  assert.equal((await initProject({ workspace: path.join(plainFile, 'not-a-directory.txt') })).error.code, 'INVALID_WORKSPACE');
  const absentForStatus = path.join(plainFile, 'absent-workspace');
  assert.equal((await getStatus({ workspace: absentForStatus })).error.code, 'PROJECT_NOT_INITIALIZED');
  assert.equal((await submitStage({ workspace: absentForStatus, stage: 'goal' })).error.code, 'PROJECT_NOT_INITIALIZED');
  assert.equal((await readState(absentForStatus)), null);

  const createdNested = await initProject({ workspace: path.join(plainFile, 'created', 'nested'), title: 'Created' });
  assert.equal(createdNested.ok, true);
  assert.equal(await fs.stat(createdNested.workspace).then(stat => stat.isDirectory()), true);

  const corrupt = await tempDir();
  await writeText(corrupt, '.dm-workflow/state.json', '{broken');
  const badStatus = await getStatus({ workspace: corrupt });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.error.code, 'STATE_INVALID');
  await assert.rejects(() => readState(corrupt), error => error.code === 'STATE_INVALID');
  const badInit = await initProject({ workspace: corrupt });
  assert.equal(badInit.ok, false);
  assert.equal(badInit.error.code, 'STATE_INVALID', 'corrupt state is never silently overwritten');

  const wrongShape = await tempDir();
  await writeJson(wrongShape, '.dm-workflow/state.json', { schemaVersion: 1, currentStage: 'eda', stages: {} });
  const shapeStatus = await getStatus({ workspace: wrongShape });
  assert.equal(shapeStatus.ok, false);
  assert.equal(shapeStatus.error.code, 'STATE_INVALID');
  const guard = await getGuardSnapshot(corrupt);
  assert.equal(guard.ok, false);
  assert.equal(guard.initialized, false);
  assert.equal(guard.code, 'STATE_INVALID');
  assert.equal(typeof guard.error.message, 'string');
});

test('default workspace uses process.cwd when workspace is omitted', async () => {
  const workspace = await tempDir();
  const previous = process.cwd();
  try {
    process.chdir(workspace);
    const created = await initProject({ title: 'Cwd project' });
    assert.equal(created.ok, true);
    assert.equal(created.workspace.toLowerCase(), (await fs.realpath(workspace)).toLowerCase());
    const status = await getStatus();
    assert.equal(status.ok, true);
    assert.equal(status.title, 'Cwd project');
    assert.equal(status.stages.goal.status, 'in_progress');
    delete process.env.DM_WORKFLOW_TEST_UNUSED;
  } finally {
    process.chdir(previous);
  }
});

test('history keeps only the latest 100 entries and persists atomic writes', async () => {
  const workspace = await workspaceAtStage('goal');
  const badGoal = { ...baseArtifact('goal'), objective: '' };
  await putArtifact(workspace, 'goal', badGoal);
  const attempts = HISTORY_LIMIT + 5;
  let last;
  for (let index = 0; index < attempts; index += 1) {
    last = await submitStage({ workspace, stage: 'goal' });
    assert.equal(last.ok, false);
    assert.equal(last.error.code, 'VALIDATION_FAILED');
  }
  const state = await readState(workspace);
  assert.equal(state.history.length, HISTORY_LIMIT);
  assert.equal(state.history[0].sequence, attempts - HISTORY_LIMIT + 1);
  assert.equal(state.history.at(-1).sequence, attempts);
  assert.equal(state.history.at(-1).result, 'rejected');
  assert.equal(state.history.at(-1).artifactPath, '.dm-workflow/artifacts/01_goal.json');
  assert.equal(state.history.at(-1).errorCount, state.history.at(-1).errors.length);
  assert.equal(state.stages.goal.status, 'in_progress');
  assert.equal(state.stages.goal.lastFailure.errorCount, 1);
  const workflowEntries = await fs.readdir(path.join(workspace, '.dm-workflow'));
  assert.deepEqual(workflowEntries.filter(name => name.endsWith('.tmp')), []);
  const raw = await fs.readFile(path.join(workspace, STATE_RELATIVE_PATH), 'utf8');
  assert.equal(raw.endsWith('\n'), true);
  assert.doesNotThrow(() => JSON.parse(raw));
  await putArtifact(workspace, 'goal', baseArtifact('goal'));
  const accepted = await submitStage({ workspace, stage: 'goal' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.state.history.length, HISTORY_LIMIT);
  assert.equal(accepted.state.history[0].sequence, attempts - HISTORY_LIMIT + 2);
  assert.equal(accepted.state.history.at(-1).sequence, attempts + 1);
  assert.equal(accepted.state.history.at(-1).result, 'accepted');
  assert.deepEqual(await fs.readdir(path.join(workspace, '.dm-workflow')).then(entries => entries.sort()), ['artifacts', 'state.json']);
});

test('plugin registers exactly three tools and every execute/render path returns structured JSON', async () => {
  const plugin = await import('../packages/dm-workflow/index.js');
  assert.equal(plugin.name, 'dm-workflow');
  assert.deepEqual(plugin.inject, ['tools']);
  assert.equal(typeof plugin.apply, 'function');
  assert.deepEqual(plugin.STAGE_IDS, ['goal', 'eda', 'preparation', 'modeling', 'evaluation', 'delivery']);
  const registered = [];
  plugin.apply({ tools: { register(tool) { registered.push(tool); return () => {}; } } });
  assert.deepEqual(registered.map(tool => tool.name), ['dm_init_project', 'dm_submit_stage', 'dm_get_status']);
  for (const tool of registered) {
    assert.equal(tool.parameters.type, 'object');
    assert.ok(tool.parameters.properties.workspace, 'workspace parameter is exposed');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.execute, 'function');
  }
  const initTool = registered.find(tool => tool.name === 'dm_init_project');
  const statusTool = registered.find(tool => tool.name === 'dm_get_status');
  const submitTool = registered.find(tool => tool.name === 'dm_submit_stage');
  const workspace = await supportWorkspace();
  const uninitializedSnapshot = await getGuardSnapshot(workspace);
  assert.equal(uninitializedSnapshot.ok, false);
  assert.equal(uninitializedSnapshot.initialized, false);
  assert.equal(uninitializedSnapshot.code, 'PROJECT_NOT_INITIALIZED');
  assert.deepEqual(uninitializedSnapshot.nextActions, ['dm_init_project']);
  const initResult = await initTool.execute({ workspace, title: 'Tool project' });
  assert.equal(initResult.ok, true);
  const renderedInit = initTool.output.render({ workspace }, initResult);
  assert.equal(renderedInit[0].type, 'text');
  assert.deepEqual(JSON.parse(renderedInit[0].text), initResult);

  const duplicate = await initTool.execute({ workspace, title: 'Again' });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, 'ALREADY_INITIALIZED');

  const statusResult = await statusTool.execute({ workspace });
  assert.equal(statusResult.ok, true);
  assert.equal(statusResult.currentStage, 'goal');
  assert.equal(statusResult.nextAction.tool, 'dm_submit_stage');
  assert.equal(statusResult.nextAction.stage, 'goal');
  assert.equal(statusResult.stages.goal.artifactExists, false);
  assert.deepEqual(JSON.parse(statusTool.output.render({ workspace }, statusResult)[0].text), statusResult);

  const missing = await submitTool.execute({ workspace, stage: 'goal' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'MISSING_ARTIFACT');
  assert.doesNotThrow(() => JSON.stringify(missing));
  assert.deepEqual(JSON.parse(submitTool.output.render({ workspace, stage: 'goal' }, missing)[0].text), missing);

  await writeJson(workspace, STAGE_DEFINITIONS.goal.artifactPath, { ...baseArtifact('goal'), objective: '' });
  const rejected = await submitTool.execute({ workspace, stage: 'goal', metrics: { hacked: true } });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(rejected.error.details.errors));
  assert.deepEqual(JSON.parse(submitTool.output.render({ workspace, stage: 'goal' }, rejected)[0].text), rejected);

  const malformed = await initTool.execute({ workspace: { unexpected: true }, title: 5 });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'INVALID_WORKSPACE');
  const badStage = await submitTool.execute({ workspace, stage: { stage: 'goal' } });
  assert.equal(badStage.ok, false);
  assert.equal(badStage.error.code, 'INVALID_STAGE');
  const badStatus = await statusTool.execute({ workspace: 99 });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.error.code, 'INVALID_WORKSPACE');

  await putArtifact(workspace, 'goal', baseArtifact('goal'));
  const accepted = await submitTool.execute({ workspace, stage: 1 });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.stage, 'goal');
  assert.equal(accepted.currentStage, 'eda');
  assert.ok(accepted.artifacts.length === 1);

  const snapshot = await getGuardSnapshot(workspace);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.initialized, true);
  assert.equal(snapshot.currentStage, 'eda');
  assert.equal(snapshot.canonicalStage, 'eda');
  assert.equal(snapshot.nextStage, 'eda');
  assert.deepEqual(snapshot.stageOrder, [...STAGE_IDS]);
  assert.equal(snapshot.stages.length, 6);
  assert.equal(snapshot.stages.find(stage => stage.id === 'goal').status, 'accepted');
  assert.equal(snapshot.stages.find(stage => stage.id === 'eda').status, 'in_progress');
  assert.equal(snapshot.stages.find(stage => stage.id === 'eda').artifactPath, '.dm-workflow/artifacts/02_eda.json');
  assert.ok(Array.isArray(snapshot.stages.find(stage => stage.id === 'goal').required));
  assert.ok(snapshot.nextAction);
  assert.equal(STATE_RELATIVE_PATH, '.dm-workflow/state.json');
  assert.equal(ARTIFACTS_RELATIVE_DIR, '.dm-workflow/artifacts');
});
