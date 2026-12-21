import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

export const STATE_RELATIVE_PATH = '.dm-workflow/state.json';
export const ARTIFACTS_RELATIVE_DIR = '.dm-workflow/artifacts';
export const HISTORY_LIMIT = 100;

const DEFINITIONS = Object.freeze({
  goal: Object.freeze({
    id: 'goal', order: 1, title: '目标定义', artifact: '01_goal.json',
    artifactPath: '.dm-workflow/artifacts/01_goal.json',
    required: Object.freeze(['objective', 'problemType', 'primaryMetric', 'successCriteria', 'targetColumn']),
  }),
  eda: Object.freeze({
    id: 'eda', order: 2, title: '探索性数据分析', artifact: '02_eda.json',
    artifactPath: '.dm-workflow/artifacts/02_eda.json',
    required: Object.freeze(['datasetPath', 'rowCount', 'columnCount', 'targetColumn', 'missingRate', 'dtypes|columns', 'leakageCandidates']),
  }),
  preparation: Object.freeze({
    id: 'preparation', order: 3, title: '数据准备', artifact: '03_preparation.json',
    artifactPath: '.dm-workflow/artifacts/03_preparation.json',
    required: Object.freeze([
      'targetColumn', 'featureCount', 'trainRows', 'validationRows', 'missingStrategy',
      'encoding', 'scaling', 'featureEngineering', 'leakageChecks', 'fitOnTrainOnly',
      'outputDatasetPath', 'rowCount',
    ]),
  }),
  modeling: Object.freeze({
    id: 'modeling', order: 4, title: '建模', artifact: '04_modeling.json',
    artifactPath: '.dm-workflow/artifacts/04_modeling.json',
    required: Object.freeze([
      'validationStrategy', 'folds', 'baselineModel', 'candidateModels', 'primaryMetric',
      'baselineScore', 'bestModel', 'bestScore', 'comparison', 'trainRows', 'validationRows',
      'testSetUsedForTuning',
    ]),
  }),
  evaluation: Object.freeze({
    id: 'evaluation', order: 5, title: '评估', artifact: '05_evaluation.json',
    artifactPath: '.dm-workflow/artifacts/05_evaluation.json',
    required: Object.freeze([
      'testMetrics', 'baselineTestScore', 'bestModel', 'baselineComparison',
      'leakageChecked', 'overfittingReviewed', 'limitations', 'testSetUsedForTuning', 'testRows',
    ]),
  }),
  delivery: Object.freeze({
    id: 'delivery', order: 6, title: '交付', artifact: '06_delivery.json',
    artifactPath: '.dm-workflow/artifacts/06_delivery.json',
    required: Object.freeze(['reportPath', 'artifacts', 'summary', 'reproducibility']),
  }),
});

export const STAGE_DEFINITIONS = DEFINITIONS;
export const STAGES = Object.freeze(Object.values(DEFINITIONS));
export const STAGE_IDS = Object.freeze(STAGES.map(stage => stage.id));

export const PROBLEM_TYPES = Object.freeze(['classification', 'regression', 'clustering']);

export const VALIDATION_RULES = Object.freeze({
  stageOrder: STAGE_IDS,
  artifactDirectory: ARTIFACTS_RELATIVE_DIR,
  stateFile: STATE_RELATIVE_PATH,
  stages: STAGES.map(stage => Object.freeze({
    stage: stage.id,
    artifactPath: stage.artifactPath,
    requiredFields: stage.required,
  })),
  global: Object.freeze([
    'Artifacts are JSON objects stored at the fixed stage paths.',
    'Workspace file references must be relative, remain inside the workspace after realpath resolution, and must not reference state.json.',
    'Stages are accepted strictly in canonical order.',
    'Metrics and checks are extracted from artifacts rather than supplied as tool arguments.',
  ]),
});

const STAGE_ALIASES = new Map();
const addAliases = (id, aliases) => {
  for (const alias of aliases) STAGE_ALIASES.set(alias.toLowerCase(), id);
};
addAliases('goal', ['goal', '目标', '目标定义', '业务目标', '问题定义', '任务定义']);
addAliases('eda', ['eda', '探索性数据分析', '数据探索', '探索分析', '数据理解']);
addAliases('preparation', ['preparation', '数据准备', '数据预处理', '预处理', '特征准备']);
addAliases('modeling', ['modeling', '建模', '模型构建', '模型训练', '模型建立']);
addAliases('evaluation', ['evaluation', '评估', '模型评估', '评价', '测试评估']);
addAliases('delivery', ['delivery', '交付', '成果交付', '最终交付', '部署']);
for (const stage of STAGES) STAGE_ALIASES.set(String(stage.order), stage.id);

export class WorkflowError extends Error {
  constructor(code, message, details, allowedActions) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    if (details !== undefined) this.details = details;
    if (allowedActions !== undefined) this.allowedActions = allowedActions;
  }
}

function failureFrom(error) {
  if (error instanceof WorkflowError) {
    const structured = { code: error.code, message: error.message };
    if (error.details !== undefined) structured.details = error.details;
    if (error.allowedActions !== undefined) structured.allowedActions = error.allowedActions;
    return { ok: false, error: structured };
  }
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'The workflow operation failed unexpectedly.',
      details: { cause: error instanceof Error ? error.message : String(error) },
    },
  };
}

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isNonEmptyString(value, maxLength = Number.POSITIVE_INFINITY) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isNonEmptyContainer(value) {
  if (Array.isArray(value)) return value.length > 0;
  return isRecord(value) && Object.keys(value).length > 0;
}

function normalizedRel(raw) {
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * Resolve a canonical stage id or one of the documented numeric/Chinese aliases.
 * @param {unknown} value
 * @returns {'goal'|'eda'|'preparation'|'modeling'|'evaluation'|'delivery'|null}
 */
export function resolveStage(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= STAGES.length ? STAGES[value - 1].id : null;
  }
  if (typeof value !== 'string') return null;
  return STAGE_ALIASES.get(value.trim().toLowerCase()) ?? null;
}

export function getNextStage(stage) {
  const id = resolveStage(stage);
  if (!id) return null;
  return DEFINITIONS[id].order < STAGES.length ? STAGES[DEFINITIONS[id].order].id : null;
}

export function normalizeMetricName(name) {
  const raw = String(name).trim().toLowerCase();
  return raw.replace(/[\s_\-./\\:]+/g, '') || raw;
}

/**
 * Metrics not explicitly recognized as lower-is-better default to higher-is-better.
 * @param {string} name
 * @returns {'higher'|'lower'}
 */
export function getMetricDirection(name) {
  const key = normalizeMetricName(name);
  let lower = false;
  if (/(loss|error|mape|smape|rmse|rmsle|msle|mae|mse|deviance|brier)/.test(key)) lower = true;
  if (['mae', 'mse', 'rmse', 'mape', 'smape', 'logloss', 'rmsle', 'msle'].includes(key)) lower = true;
  return lower ? 'lower' : 'higher';
}

/**
 * Check the conventional range of well-known metric families. Other finite
 * metrics are accepted without a speculative range restriction.
 */
export function getMetricRangeViolation(name, score) {
  if (!isFiniteNumber(score)) return { code: 'INVALID_TYPE', message: 'must be a finite number' };
  const key = normalizeMetricName(name);
  const direction = getMetricDirection(name);
  if (direction === 'lower') {
    if (score < 0) return { code: 'OUT_OF_RANGE', message: 'must be greater than or equal to 0' };
    if (['brier', 'brierscore'].includes(key) && score > 1) {
      return { code: 'OUT_OF_RANGE', message: 'must be between 0 and 1' };
    }
    return null;
  }
  if (['r2', 'r2score', 'rsquared', 'coefficientofdetermination'].includes(key)) {
    if (score > 1) return { code: 'OUT_OF_RANGE', message: 'must be less than or equal to 1 (negative values are allowed)' };
    return null;
  }
  if (/^(accuracy|balancedaccuracy|topkaccuracy|exactmatchaccuracy)$/.test(key) || key.endsWith('accuracy')) {
    if (score < 0 || score > 1) return { code: 'OUT_OF_RANGE', message: 'must be between 0 and 1' };
    return null;
  }
  if (
    /^(f1|f1score|fscore|precision|weightedprecision|macroprecision|microprecision|recall|weightedrecall|macrorecall|microrecall|sensitivity|specificity|truenegativerate|truepositiverate|auc|rocauc|prauc|averageprecision|precisionrecallauc|jaccard|dice|matthews|mcc|cohenkappa|kappa)/.test(key)
    || key.endsWith('f1')
  ) {
    if (key.startsWith('matthews') || key === 'mcc' || key.includes('kappa')) {
      if (score < -1 || score > 1) return { code: 'OUT_OF_RANGE', message: 'must be between -1 and 1' };
      return null;
    }
    if (score < 0 || score > 1) return { code: 'OUT_OF_RANGE', message: 'must be between 0 and 1' };
    return null;
  }
  return null;
}

export function isValidMetricScore(name, score) {
  return isFiniteNumber(score) && getMetricRangeViolation(name, score) === null;
}

class ValidationErrors {
  constructor() {
    this.items = [];
  }

  add(field, code, message) {
    this.items.push({ field, code, message: `${field}: ${message}` });
  }
}

function requiredText(errors, artifact, field, { max = 5000 } = {}) {
  const value = artifact[field];
  if (value === undefined) {
    errors.add(field, 'REQUIRED', 'is required');
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.add(field, 'INVALID_TYPE', 'must be a string');
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    errors.add(field, 'EMPTY', 'must be a non-empty string');
    return undefined;
  }
  if (value.length > max) {
    errors.add(field, 'TOO_LONG', `must contain at most ${max} characters`);
    return undefined;
  }
  return trimmed;
}

function requiredNumber(errors, artifact, field, { integer = false, min, max } = {}) {
  const value = artifact[field];
  if (value === undefined) {
    errors.add(field, 'REQUIRED', 'is required');
    return undefined;
  }
  if (typeof value !== 'number') {
    errors.add(field, 'INVALID_TYPE', 'must be a number');
    return undefined;
  }
  if (!Number.isFinite(value)) {
    errors.add(field, 'NOT_FINITE', 'must be a finite number');
    return undefined;
  }
  if (integer && !Number.isSafeInteger(value)) {
    errors.add(field, 'INVALID_TYPE', 'must be an integer');
    return undefined;
  }
  let outOfRange = false;
  if (min !== undefined && value < min) outOfRange = true;
  if (max !== undefined && value > max) outOfRange = true;
  if (outOfRange) {
    const suffix = max === undefined ? `greater than or equal to ${min}` : `between ${min} and ${max}`;
    errors.add(field, 'OUT_OF_RANGE', `must be ${suffix}`);
  }
  return value;
}

function requiredBoolean(errors, artifact, field, expected) {
  const value = artifact[field];
  if (value === undefined) {
    errors.add(field, expected ? 'MUST_BE_TRUE' : 'MUST_BE_FALSE', `must be ${expected}`);
    return false;
  }
  if (typeof value !== 'boolean') {
    errors.add(field, expected ? 'MUST_BE_TRUE' : 'MUST_BE_FALSE', `must be ${expected}`);
    return false;
  }
  if (value !== expected) {
    errors.add(field, expected ? 'MUST_BE_TRUE' : 'MUST_BE_FALSE', `must be ${expected}`);
    return false;
  }
  return true;
}

function captureOptionalSummary(errors, artifact, result, { required = false } = {}) {
  const value = artifact.summary;
  if (value === undefined) {
    if (required) errors.add('summary', 'REQUIRED', 'is required');
    return;
  }
  if (typeof value !== 'string') {
    errors.add('summary', 'INVALID_TYPE', 'must be a string');
    return;
  }
  if (value.trim().length === 0) {
    errors.add('summary', 'EMPTY', 'must be a non-empty string');
    return;
  }
  if (value.length > 20000) {
    errors.add('summary', 'TOO_LONG', 'must contain at most 20000 characters');
    return;
  }
  result.summary = value.trim();
}

function isSamePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isOutside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function unsafePathProblem(raw) {
  if (typeof raw !== 'string') return { code: 'INVALID_TYPE', message: 'must be a relative file path string' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { code: 'EMPTY', message: 'must be a non-empty relative path' };
  if (raw.includes('\0')) return { code: 'PATH_INVALID', message: 'must not contain NUL bytes' };
  if (raw.length > 1024) return { code: 'PATH_TOO_LONG', message: 'must contain at most 1024 characters' };
  if (path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    return { code: 'ABSOLUTE_PATH_NOT_ALLOWED', message: 'must be relative to the workspace' };
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    return { code: 'PATH_TRAVERSAL', message: 'must not contain parent-directory traversal' };
  }
  const normalizedSlash = trimmed.replaceAll('\\', '/');
  if (path.posix.normalize(normalizedSlash).split('/').includes('..')) {
    return { code: 'PATH_TRAVERSAL', message: 'must not traverse outside the workspace' };
  }
  return null;
}

async function validateWorkspaceFile(errors, raw, options) {
  const {
    field, workspaceReal, requireNonEmpty = false, readText = false,
  } = options;
  const problem = unsafePathProblem(raw);
  if (problem) {
    errors.add(field, problem.code, problem.message);
    return null;
  }
  if (typeof workspaceReal !== 'string') {
    errors.add(field, 'WORKSPACE_UNAVAILABLE', 'requires an existing workspace for path validation');
    return null;
  }
  const slashPath = raw.trim().replaceAll('\\', '/');
  const candidate = path.resolve(workspaceReal, slashPath);
  if (isOutside(workspaceReal, candidate)) {
    errors.add(field, 'PATH_OUTSIDE_WORKSPACE', 'must resolve inside the workspace');
    return null;
  }
  let realPath;
  try {
    realPath = await fs.realpath(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      errors.add(field, 'FILE_NOT_FOUND', 'does not reference an existing workspace file');
    } else {
      errors.add(field, 'PATH_UNREADABLE', `could not be resolved (${error?.code ?? 'filesystem error'})`);
    }
    return null;
  }
  if (isOutside(workspaceReal, realPath)) {
    errors.add(field, 'PATH_OUTSIDE_WORKSPACE', 'must remain inside the workspace after symlink resolution');
    return null;
  }
  const stateFile = path.join(workspaceReal, '.dm-workflow', 'state.json');
  if (isSamePath(candidate, stateFile) || isSamePath(realPath, stateFile)) {
    errors.add(field, 'STATE_FILE_FORBIDDEN', 'must not reference .dm-workflow/state.json');
    return null;
  }
  let stat;
  try {
    stat = await fs.stat(realPath);
  } catch (error) {
    errors.add(field, 'PATH_UNREADABLE', `could not be inspected (${error?.code ?? 'filesystem error'})`);
    return null;
  }
  if (!stat.isFile()) {
    errors.add(field, 'NOT_A_FILE', 'must reference a regular file');
    return null;
  }
  let text;
  if (readText) {
    try {
      text = await fs.readFile(realPath, 'utf8');
    } catch (error) {
      errors.add(field, 'FILE_READ_FAILED', `could not be read (${error?.code ?? 'filesystem error'})`);
      return null;
    }
  }
  if (requireNonEmpty) {
    if (stat.size === 0 || (readText && text.trim().length === 0)) {
      errors.add(field, 'EMPTY_FILE', 'must reference a non-empty file');
      return null;
    }
  }
  const relative = path.relative(workspaceReal, candidate).split(path.sep).join('/');
  return {
    normalized: normalizedRel(relative),
    candidate,
    realPath,
    size: stat.size,
    text,
    characters: text === undefined ? undefined : Array.from(text).length,
  };
}

function checkOptionalStringOrArray(errors, artifact, field, { allowObject = false, nonEmpty = true } = {}) {
  const value = artifact[field];
  if (value === undefined) {
    if (nonEmpty) errors.add(field, 'REQUIRED', 'is required');
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      errors.add(field, 'EMPTY', 'must be a non-empty string or non-empty container');
      return undefined;
    }
    if (value.length > 5000) {
      errors.add(field, 'TOO_LONG', 'must contain at most 5000 characters');
      return undefined;
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      errors.add(field, 'EMPTY', 'must contain at least one item');
      return undefined;
    }
    let valid = true;
    value.forEach((entry, index) => {
      if (typeof entry === 'string') {
        if (!entry.trim()) {
          errors.add(`${field}[${index}]`, 'EMPTY', 'must be a non-empty string');
          valid = false;
        }
      } else if (!(isRecord(entry) && Object.keys(entry).length > 0)) {
        errors.add(`${field}[${index}]`, 'INVALID_TYPE', 'must be a non-empty string or non-empty object');
        valid = false;
      }
    });
    return valid ? value : undefined;
  }
  if (allowObject && isRecord(value)) {
    if (Object.keys(value).length === 0) {
      errors.add(field, 'EMPTY', 'must contain at least one entry');
      return undefined;
    }
    return value;
  }
  errors.add(field, 'INVALID_TYPE', allowObject
    ? 'must be a non-empty string, array, or object'
    : 'must be a non-empty string or array');
  return undefined;
}

function validColumnDescriptor(value) {
  if (isNonEmptyString(value)) return true;
  if (!isRecord(value)) return false;
  return isNonEmptyString(value.type) || isNonEmptyString(value.dtype);
}

function hasColumnTypeStructure(artifact) {
  const { dtypes, columns } = artifact;
  if (isRecord(dtypes) && Object.keys(dtypes).length > 0) {
    const entries = Object.entries(dtypes);
    if (entries.every(([key, value]) => isNonEmptyString(key) && validColumnDescriptor(value))) return true;
  }
  if (isRecord(columns) && Object.keys(columns).length > 0) {
    const entries = Object.entries(columns);
    if (entries.every(([key, value]) => isNonEmptyString(key) && validColumnDescriptor(value))) return true;
  }
  if (Array.isArray(columns) && columns.length > 0) {
    return columns.every(entry => isRecord(entry)
      && (isNonEmptyString(entry.name) || isNonEmptyString(entry.column))
      && validColumnDescriptor(entry));
  }
  return false;
}

function leakageEntryText(entry) {
  if (typeof entry === 'string') return entry;
  if (!isRecord(entry)) return '';
  try {
    return JSON.stringify(entry);
  } catch {
    return '';
  }
}

function declaresTrainOnlyFitting(entries) {
  const text = entries.map(leakageEntryText).join('\n').toLowerCase();
  const mentionsTraining = /训练|train(?:ing)?/.test(text);
  const mentionsExclusive = /只在|仅在|只使用|仅使用|仅用|只用|单独|独立|隔离|只|仅|only|alone|strictly|restrict(?:ed|ion)?|limit(?:ed)?|within|without|just|merely|exclusiv(?:e|ely)|solely|separately|independently/.test(text);
  const mentionsPreprocessingOrFitting = /拟合|fit|预处理|preprocess(?:ing|or)?|变换|transform|编码|encoding|编码器|缩放|scal(?:e|er|ing)|填充|imput/.test(text);
  return mentionsTraining && mentionsExclusive && mentionsPreprocessingOrFitting;
}

async function validateGoal(errors, artifact, checks, context) {
  const objective = requiredText(errors, artifact, 'objective', { max: 5000 });
  let problemType;
  if (artifact.problemType === undefined) {
    errors.add('problemType', 'REQUIRED', 'is required');
  } else if (typeof artifact.problemType !== 'string') {
    errors.add('problemType', 'INVALID_TYPE', 'must be a string');
  } else {
    problemType = artifact.problemType.trim();
    if (!PROBLEM_TYPES.includes(problemType)) {
      errors.add('problemType', 'INVALID_VALUE', `must be one of: ${PROBLEM_TYPES.join(', ')}`);
    }
  }
  const primaryMetric = requiredText(errors, artifact, 'primaryMetric', { max: 120 });
  const criteria = artifact.successCriteria;
  if (criteria === undefined) {
    errors.add('successCriteria', 'REQUIRED', 'is required');
  } else if (typeof criteria === 'string') {
    if (criteria.trim().length === 0) errors.add('successCriteria', 'EMPTY', 'must be a non-empty string or finite number');
    else if (criteria.length > 2000) errors.add('successCriteria', 'TOO_LONG', 'must contain at most 2000 characters');
  } else if (typeof criteria === 'number') {
    if (!Number.isFinite(criteria)) errors.add('successCriteria', 'NOT_FINITE', 'must be a finite number');
  } else {
    errors.add('successCriteria', 'INVALID_TYPE', 'must be a non-empty string or finite number');
  }
  let targetColumn;
  const target = artifact.targetColumn;
  const clustering = problemType === 'clustering';
  if (target === undefined || target === null || (typeof target === 'string' && target.trim() === '')) {
    if (!clustering) errors.add('targetColumn', 'REQUIRED', 'must be a non-empty string unless problemType is clustering');
  } else if (typeof target !== 'string') {
    errors.add('targetColumn', 'INVALID_TYPE', 'must be a string');
  } else if (target.length > 256) {
    errors.add('targetColumn', 'TOO_LONG', 'must contain at most 256 characters');
  } else {
    targetColumn = target.trim();
  }
  if (objective) checks.push('goal: objective is a non-empty string');
  if (problemType && PROBLEM_TYPES.includes(problemType)) checks.push(`goal: problemType "${problemType}" is supported`);
  if (primaryMetric) checks.push('goal: primaryMetric is declared');
  if (typeof criteria === 'string' ? criteria.trim().length > 0 : isFiniteNumber(criteria)) checks.push('goal: successCriteria is valid');
  if (clustering || targetColumn) checks.push(clustering ? 'goal: clustering targetColumn is optional' : 'goal: targetColumn is declared');
  return {
    metrics: {
      problemType: PROBLEM_TYPES.includes(problemType) ? problemType : null,
      primaryMetric: primaryMetric ?? null,
      targetColumn: targetColumn ?? null,
      direction: primaryMetric ? getMetricDirection(primaryMetric) : null,
    },
  };
}

async function validateEda(errors, artifact, checks, context) {
  const datasetInfo = await validateWorkspaceFile(errors, artifact.datasetPath, {
    field: 'datasetPath', workspaceReal: context.workspaceReal, requireNonEmpty: true,
  });
  if (datasetInfo) checks.push(`eda: datasetPath exists inside the workspace (${datasetInfo.size} bytes)`);
  const rowCount = requiredNumber(errors, artifact, 'rowCount', { integer: true, min: 2, max: 1_000_000_000_000 });
  const columnCount = requiredNumber(errors, artifact, 'columnCount', { integer: true, min: 1, max: 100_000 });
  const goalType = context.state?.stages?.goal?.metrics?.problemType ?? context.goal?.problemType;
  const clustering = goalType === 'clustering' || artifact.problemType === 'clustering';
  const target = artifact.targetColumn;
  let targetColumn;
  if (target === undefined || target === null || (typeof target === 'string' && target.trim() === '')) {
    if (!clustering) errors.add('targetColumn', 'REQUIRED', 'must be a non-empty string unless the goal problemType is clustering');
  } else if (typeof target !== 'string') {
    errors.add('targetColumn', 'INVALID_TYPE', 'must be a string');
  } else if (target.length > 256) {
    errors.add('targetColumn', 'TOO_LONG', 'must contain at most 256 characters');
  } else {
    targetColumn = target.trim();
  }
  let missingColumns = 0;
  if (!isRecord(artifact.missingRate)) {
    errors.add('missingRate', artifact.missingRate === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an object mapping columns to rates');
  } else {
    const entries = Object.entries(artifact.missingRate);
    if (entries.length === 0) {
      errors.add('missingRate', 'EMPTY', 'must contain at least one column entry');
    } else {
      for (const [column, rate] of entries) {
        if (!column.trim()) {
          errors.add('missingRate', 'INVALID_KEY', 'column names must be non-empty');
          continue;
        }
        if (!isFiniteNumber(rate)) {
          errors.add(`missingRate.${column}`, 'NOT_FINITE', 'must be a finite number between 0 and 1');
        } else if (rate < 0 || rate > 1) {
          errors.add(`missingRate.${column}`, 'OUT_OF_RANGE', 'must be between 0 and 1');
        } else {
          missingColumns += 1;
        }
      }
    }
  }
  if (!hasColumnTypeStructure(artifact)) {
    errors.add('dtypes|columns', 'INVALID_TYPE', 'dtypes (non-empty object) or columns must record column types');
  } else {
    checks.push('eda: column types are recorded');
  }
  let leakageCount = 0;
  if (!Array.isArray(artifact.leakageCandidates)) {
    errors.add('leakageCandidates', artifact.leakageCandidates === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an array of strings');
  } else {
    artifact.leakageCandidates.forEach((entry, index) => {
      if (typeof entry !== 'string') errors.add(`leakageCandidates[${index}]`, 'INVALID_TYPE', 'must be a string');
      else if (!entry.trim()) errors.add(`leakageCandidates[${index}]`, 'EMPTY', 'must be a non-empty string');
      else leakageCount += 1;
    });
    if (leakageCount === artifact.leakageCandidates.length) checks.push('eda: leakageCandidates is a string array');
  }
  if (artifact.classBalance !== undefined && !isRecord(artifact.classBalance)) {
    errors.add('classBalance', 'INVALID_TYPE', 'must be an object when provided');
  }
  if (isInteger(rowCount) && rowCount >= 2) checks.push('eda: rowCount is an integer >= 2');
  if (isInteger(columnCount) && columnCount >= 1) checks.push('eda: columnCount is a positive integer');
  if (missingColumns > 0) checks.push(`eda: ${missingColumns} missingRate entries are finite values in [0,1]`);
  return {
    metrics: {
      datasetPath: datasetInfo?.normalized ?? null,
      rowCount: rowCount ?? null,
      columnCount: columnCount ?? null,
      targetColumn: targetColumn ?? null,
      missingRateColumns: missingColumns,
      leakageCandidateCount: leakageCount,
    },
  };
}

async function validatePreparation(errors, artifact, checks, context) {
  const targetColumn = requiredText(errors, artifact, 'targetColumn', { max: 256 });
  const featureCount = requiredNumber(errors, artifact, 'featureCount', { integer: true, min: 1, max: 100_000 });
  const trainRows = requiredNumber(errors, artifact, 'trainRows', { integer: true, min: 1, max: 1_000_000_000_000 });
  const validationRows = requiredNumber(errors, artifact, 'validationRows', { integer: true, min: 1, max: 1_000_000_000_000 });
  checkOptionalStringOrArray(errors, artifact, 'missingStrategy');
  checkOptionalStringOrArray(errors, artifact, 'encoding');
  checkOptionalStringOrArray(errors, artifact, 'scaling', { allowObject: true });
  let featureEngineering;
  if (!Array.isArray(artifact.featureEngineering)) {
    errors.add('featureEngineering', artifact.featureEngineering === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an array');
  } else {
    featureEngineering = artifact.featureEngineering;
    featureEngineering.forEach((entry, index) => {
      if (typeof entry === 'string') {
        if (!entry.trim()) errors.add(`featureEngineering[${index}]`, 'EMPTY', 'must be a non-empty string');
      } else if (!(isRecord(entry) && Object.keys(entry).length > 0)) {
        errors.add(`featureEngineering[${index}]`, 'INVALID_TYPE', 'must be a non-empty string or non-empty object');
      }
    });
  }
  let validLeakageEntries = [];
  if (!Array.isArray(artifact.leakageChecks)) {
    errors.add('leakageChecks', artifact.leakageChecks === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be a non-empty array of strings or objects');
  } else if (artifact.leakageChecks.length === 0) {
    errors.add('leakageChecks', 'EMPTY', 'must contain at least one leakage check');
  } else {
    artifact.leakageChecks.forEach((entry, index) => {
      if (typeof entry === 'string') {
        if (!entry.trim()) errors.add(`leakageChecks[${index}]`, 'EMPTY', 'must be a non-empty string');
        else validLeakageEntries.push(entry);
      } else if (isRecord(entry) && Object.keys(entry).length > 0) {
        validLeakageEntries.push(entry);
      } else {
        errors.add(`leakageChecks[${index}]`, 'INVALID_TYPE', 'must be a non-empty string or non-empty object');
      }
    });
    if (validLeakageEntries.length > 0) {
      if (!declaresTrainOnlyFitting(validLeakageEntries)) {
        errors.add('leakageChecks', 'TRAIN_ONLY_DECLARATION_MISSING', 'must declare that preprocessing/fitting happens only on training folds');
      } else {
        checks.push('preparation: leakageChecks declares training-fold-only fitting');
      }
    }
  }
  requiredBoolean(errors, artifact, 'fitOnTrainOnly', true);
  const outputInfo = await validateWorkspaceFile(errors, artifact.outputDatasetPath, {
    field: 'outputDatasetPath', workspaceReal: context.workspaceReal, requireNonEmpty: true,
  });
  if (outputInfo) checks.push(`preparation: outputDatasetPath is a non-empty workspace file (${outputInfo.size} bytes)`);
  const rowCount = requiredNumber(errors, artifact, 'rowCount', { integer: true, min: 2, max: 1_000_000_000_000 });
  if (isInteger(rowCount) && isInteger(trainRows) && isInteger(validationRows) && trainRows >= 1 && validationRows >= 1 && trainRows + validationRows > rowCount) {
    errors.add('rowCount', 'INCONSISTENT_SPLIT', 'must be at least trainRows + validationRows');
  }
  if (targetColumn) checks.push('preparation: targetColumn is declared');
  if (isInteger(featureCount) && featureCount >= 1) checks.push('preparation: featureCount is a positive integer');
  if (isInteger(trainRows) && trainRows >= 1 && isInteger(validationRows) && validationRows >= 1) checks.push('preparation: train and validation row counts are positive');
  if (artifact.missingStrategy !== undefined) checks.push('preparation: missingStrategy is declared');
  if (artifact.encoding !== undefined) checks.push('preparation: encoding is declared');
  if (artifact.scaling !== undefined) checks.push('preparation: scaling is declared');
  if (Array.isArray(featureEngineering)) checks.push('preparation: featureEngineering is an array');
  if (artifact.fitOnTrainOnly === true) checks.push('preparation: fitOnTrainOnly is true');
  return {
    metrics: {
      targetColumn: targetColumn ?? null,
      featureCount: featureCount ?? null,
      trainRows: trainRows ?? null,
      validationRows: validationRows ?? null,
      rowCount: rowCount ?? null,
      fitOnTrainOnly: artifact.fitOnTrainOnly === true,
      outputDatasetPath: outputInfo?.normalized ?? null,
    },
  };
}

function validateScoreField(errors, field, score, metricName, { required = false } = {}) {
  if (score === undefined) {
    if (required) errors.add(field, 'REQUIRED', 'is required');
    return undefined;
  }
  if (typeof score !== 'number') {
    errors.add(field, 'INVALID_TYPE', 'must be a finite number');
    return undefined;
  }
  if (!Number.isFinite(score)) {
    errors.add(field, 'NOT_FINITE', 'must be a finite number');
    return undefined;
  }
  if (isNonEmptyString(metricName)) {
    const violation = getMetricRangeViolation(metricName, score);
    if (violation) errors.add(field, violation.code, violation.message);
  }
  return score;
}

async function validateModeling(errors, artifact, checks, context) {
  const validationStrategy = requiredText(errors, artifact, 'validationStrategy', { max: 1000 });
  const folds = requiredNumber(errors, artifact, 'folds', { integer: true, min: 2, max: 1_000_000 });
  const baselineModel = requiredText(errors, artifact, 'baselineModel', { max: 256 });
  let candidates = [];
  if (!Array.isArray(artifact.candidateModels)) {
    errors.add('candidateModels', artifact.candidateModels === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an array of model names');
  } else if (artifact.candidateModels.length === 0) {
    errors.add('candidateModels', 'EMPTY', 'must contain at least one candidate model');
  } else {
    artifact.candidateModels.forEach((candidate, index) => {
      if (typeof candidate !== 'string') errors.add(`candidateModels[${index}]`, 'INVALID_TYPE', 'must be a non-empty string');
      else if (!candidate.trim()) errors.add(`candidateModels[${index}]`, 'EMPTY', 'must be a non-empty string');
      else if (candidate.length > 256) errors.add(`candidateModels[${index}]`, 'TOO_LONG', 'must contain at most 256 characters');
      else candidates.push(candidate.trim());
    });
    if (baselineModel && candidates.length > 0 && !candidates.some(candidate => candidate !== baselineModel)) {
      errors.add('candidateModels', 'NO_DISTINCT_CANDIDATE', 'must include at least one candidate different from baselineModel');
    }
  }
  const primaryMetric = requiredText(errors, artifact, 'primaryMetric', { max: 120 });
  const goalMetric = context.state?.stages?.goal?.metrics?.primaryMetric ?? context.goal?.primaryMetric;
  if (goalMetric && primaryMetric && normalizeMetricName(goalMetric) !== normalizeMetricName(primaryMetric)) {
    errors.add('primaryMetric', 'MISMATCH', `must match the goal primaryMetric "${goalMetric}"`);
  } else if (goalMetric && primaryMetric) {
    checks.push(`modeling: primaryMetric matches goal ("${goalMetric}")`);
  }
  const baselineScore = validateScoreField(errors, 'baselineScore', artifact.baselineScore, primaryMetric, { required: true });
  const bestScore = validateScoreField(errors, 'bestScore', artifact.bestScore, primaryMetric, { required: true });
  const bestModel = requiredText(errors, artifact, 'bestModel', { max: 256 });
  let comparisonEntries = [];
  if (!Array.isArray(artifact.comparison)) {
    errors.add('comparison', artifact.comparison === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an array of model comparison records');
  } else if (artifact.comparison.length < 2) {
    errors.add('comparison', 'TOO_FEW_ENTRIES', 'must contain at least two comparison records');
  }
  if (Array.isArray(artifact.comparison)) {
    artifact.comparison.forEach((entry, index) => {
      const field = `comparison[${index}]`;
      if (!isRecord(entry)) {
        errors.add(field, 'INVALID_TYPE', 'must be an object with model, metric, and score');
        return;
      }
      const model = requiredText(errors, entry, 'model', { max: 256 });
      const metric = requiredText(errors, entry, 'metric', { max: 120 });
      const score = validateScoreField(errors, 'score', entry.score, metric, { required: true });
      if (model && metric && isFiniteNumber(score)) {
        comparisonEntries.push({ model, metric, metricKey: normalizeMetricName(metric), score });
      }
    });
  }
  const possibleBest = new Set([baselineModel, ...candidates].filter(Boolean));
  if (bestModel && !possibleBest.has(bestModel)) {
    errors.add('bestModel', 'NOT_A_CANDIDATE', 'must be the baseline model or one of candidateModels');
  }
  if (bestModel && baselineModel && bestModel === baselineModel && isFiniteNumber(baselineScore) && isFiniteNumber(bestScore) && bestScore !== baselineScore) {
    errors.add('bestScore', 'INCONSISTENT_BASELINE', 'must equal baselineScore when bestModel is the baseline model');
  }
  if (primaryMetric) {
    const primaryKey = normalizeMetricName(primaryMetric);
    const primaryEntries = comparisonEntries.filter(entry => entry.metricKey === primaryKey);
    if (Array.isArray(artifact.comparison) && baselineModel && !primaryEntries.some(entry => entry.model === baselineModel)) {
      errors.add('comparison', 'MISSING_BASELINE', 'must include the baseline model for the primary metric');
    }
    if (Array.isArray(artifact.comparison) && bestModel && !primaryEntries.some(entry => entry.model === bestModel)) {
      errors.add('comparison', 'MISSING_BEST', 'must include the best model for the primary metric');
    }
    if (baselineModel && isFiniteNumber(baselineScore)) {
      for (const entry of primaryEntries.filter(item => item.model === baselineModel && item.score !== baselineScore)) {
        errors.add('comparison', 'SCORE_MISMATCH', `baseline comparison score ${entry.score} must equal baselineScore ${baselineScore}`);
      }
    }
    if (bestModel && isFiniteNumber(bestScore)) {
      for (const entry of primaryEntries.filter(item => item.model === bestModel && item.score !== bestScore)) {
        errors.add('comparison', 'SCORE_MISMATCH', `best comparison score ${entry.score} must equal bestScore ${bestScore}`);
      }
    }
  }
  const direction = primaryMetric ? getMetricDirection(primaryMetric) : 'higher';
  if (primaryMetric && isFiniteNumber(baselineScore) && isFiniteNumber(bestScore)) {
    const worse = direction === 'higher' ? bestScore < baselineScore : bestScore > baselineScore;
    if (worse) {
      errors.add('bestScore', 'WORSE_THAN_BASELINE', direction === 'higher'
        ? 'must be greater than or equal to baselineScore for a higher-is-better metric'
        : 'must be less than or equal to baselineScore for a lower-is-better metric');
    } else {
      checks.push(`modeling: bestScore is at least as good as baselineScore (${direction} is better)`);
    }
  }
  const trainRows = requiredNumber(errors, artifact, 'trainRows', { integer: true, min: 1, max: 1_000_000_000_000 });
  const validationRows = requiredNumber(errors, artifact, 'validationRows', { integer: true, min: 1, max: 1_000_000_000_000 });
  requiredBoolean(errors, artifact, 'testSetUsedForTuning', false);
  if (validationStrategy) checks.push('modeling: validationStrategy is declared');
  if (isInteger(folds) && folds >= 2) checks.push('modeling: folds is an integer >= 2');
  if (baselineModel && candidates.some(candidate => candidate !== baselineModel)) checks.push('modeling: baseline and distinct candidate models are declared');
  if (isFiniteNumber(baselineScore)) checks.push('modeling: baselineScore is finite and in range');
  if (isFiniteNumber(bestScore)) checks.push('modeling: bestScore is finite and in range');
  if (bestModel && possibleBest.has(bestModel)) checks.push('modeling: bestModel belongs to compared models');
  if (Array.isArray(artifact.comparison) && artifact.comparison.length >= 2) checks.push('modeling: comparison contains at least two records');
  if (isInteger(trainRows) && isInteger(validationRows) && trainRows >= 1 && validationRows >= 1) checks.push('modeling: trainRows and validationRows are positive');
  if (artifact.testSetUsedForTuning === false) checks.push('modeling: testSetUsedForTuning is false');
  return {
    metrics: {
      primaryMetric: primaryMetric ?? null,
      direction,
      baselineModel: baselineModel ?? null,
      baselineScore: baselineScore ?? null,
      bestModel: bestModel ?? null,
      bestScore: bestScore ?? null,
      validationStrategy: validationStrategy ?? null,
      folds: folds ?? null,
      trainRows: trainRows ?? null,
      validationRows: validationRows ?? null,
    },
  };
}

function findMetricKey(metrics, expected) {
  if (!isRecord(metrics) || !isNonEmptyString(expected)) return null;
  if (Object.prototype.hasOwnProperty.call(metrics, expected)) return expected;
  const expectedKey = normalizeMetricName(expected);
  return Object.keys(metrics).find(key => normalizeMetricName(key) === expectedKey) ?? null;
}

async function validateEvaluation(errors, artifact, checks, context) {
  const modelingMetrics = context.state?.stages?.modeling?.metrics;
  const primaryMetric = isNonEmptyString(modelingMetrics?.primaryMetric)
    ? modelingMetrics.primaryMetric.trim()
    : (isNonEmptyString(context.primaryMetric) ? context.primaryMetric.trim()
      : (isNonEmptyString(artifact.primaryMetric) ? artifact.primaryMetric.trim() : undefined));
  const direction = primaryMetric ? getMetricDirection(primaryMetric) : (isNonEmptyString(modelingMetrics?.direction) ? modelingMetrics.direction : 'higher');
  let primaryKey = null;
  let testScore;
  if (!isRecord(artifact.testMetrics)) {
    errors.add('testMetrics', artifact.testMetrics === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an object of numeric test metrics');
  } else if (Object.keys(artifact.testMetrics).length === 0) {
    errors.add('testMetrics', 'EMPTY', 'must contain the primary metric');
  } else if (!primaryMetric) {
    errors.add('primaryMetric', 'CONTEXT_REQUIRED', 'requires the accepted modeling primaryMetric to validate testMetrics');
  } else {
    primaryKey = findMetricKey(artifact.testMetrics, primaryMetric);
    if (!primaryKey) {
      errors.add(`testMetrics.${primaryMetric}`, 'REQUIRED', `must contain the primary metric "${primaryMetric}"`);
    } else {
      testScore = validateScoreField(errors, `testMetrics.${primaryKey}`, artifact.testMetrics[primaryKey], primaryMetric, { required: true });
    }
    for (const [metric, value] of Object.entries(artifact.testMetrics)) {
      if (metric === primaryKey) continue;
      if (typeof value === 'number') {
        const violation = getMetricRangeViolation(metric, value);
        if (violation) errors.add(`testMetrics.${metric}`, violation.code, violation.message);
      }
    }
  }
  const baselineTestScore = validateScoreField(errors, 'baselineTestScore', artifact.baselineTestScore, primaryMetric, { required: true });
  const bestModel = requiredText(errors, artifact, 'bestModel', { max: 256 });
  const expectedBestModel = modelingMetrics?.bestModel ?? context.bestModel;
  if (bestModel && expectedBestModel && bestModel !== String(expectedBestModel).trim()) {
    errors.add('bestModel', 'MISMATCH', `must match the modeling bestModel "${expectedBestModel}"`);
  } else if (bestModel && expectedBestModel) {
    checks.push(`evaluation: bestModel matches modeling ("${expectedBestModel}")`);
  }
  const baselineComparison = artifact.baselineComparison;
  if (baselineComparison === undefined) {
    errors.add('baselineComparison', 'REQUIRED', 'is required');
  } else if (typeof baselineComparison === 'string') {
    if (!baselineComparison.trim()) errors.add('baselineComparison', 'EMPTY', 'must be a non-empty string or non-empty object');
    else if (baselineComparison.length > 5000) errors.add('baselineComparison', 'TOO_LONG', 'must contain at most 5000 characters');
  } else if (!(isRecord(baselineComparison) && Object.keys(baselineComparison).length > 0)) {
    errors.add('baselineComparison', 'INVALID_TYPE', 'must be a non-empty string or non-empty object');
  }
  requiredBoolean(errors, artifact, 'leakageChecked', true);
  requiredBoolean(errors, artifact, 'overfittingReviewed', true);
  let limitationsCount = 0;
  if (!Array.isArray(artifact.limitations)) {
    errors.add('limitations', artifact.limitations === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be a non-empty array of strings');
  } else if (artifact.limitations.length === 0) {
    errors.add('limitations', 'EMPTY', 'must contain at least one limitation');
  } else {
    artifact.limitations.forEach((entry, index) => {
      if (typeof entry !== 'string') errors.add(`limitations[${index}]`, 'INVALID_TYPE', 'must be a non-empty string');
      else if (!entry.trim()) errors.add(`limitations[${index}]`, 'EMPTY', 'must be a non-empty string');
      else if (entry.length > 2000) errors.add(`limitations[${index}]`, 'TOO_LONG', 'must contain at most 2000 characters');
      else limitationsCount += 1;
    });
    if (limitationsCount > 0) checks.push('evaluation: limitations are documented');
  }
  if (artifact.reportSections !== undefined) {
    if (!Array.isArray(artifact.reportSections)) {
      errors.add('reportSections', 'INVALID_TYPE', 'must be an array when provided');
    } else {
      artifact.reportSections.forEach((entry, index) => {
        if (typeof entry === 'string') {
          if (!entry.trim()) errors.add(`reportSections[${index}]`, 'EMPTY', 'must be a non-empty string');
        } else if (!(isRecord(entry) && Object.keys(entry).length > 0)) {
          errors.add(`reportSections[${index}]`, 'INVALID_TYPE', 'must be a non-empty string or non-empty object');
        }
      });
    }
  }
  requiredBoolean(errors, artifact, 'testSetUsedForTuning', false);
  const testRows = requiredNumber(errors, artifact, 'testRows', { integer: true, min: 1, max: 1_000_000_000_000 });
  if (primaryMetric && isFiniteNumber(testScore) && isFiniteNumber(baselineTestScore)) {
    const worse = direction === 'lower' ? testScore > baselineTestScore : testScore < baselineTestScore;
    if (worse) {
      errors.add(`testMetrics.${primaryKey ?? primaryMetric}`, 'WORSE_THAN_BASELINE', direction === 'higher'
        ? 'must be greater than or equal to baselineTestScore for a higher-is-better metric'
        : 'must be less than or equal to baselineTestScore for a lower-is-better metric');
    } else {
      checks.push(`evaluation: test score is at least as good as baseline (${direction} is better)`);
    }
  }
  if (baselineComparison !== undefined) checks.push('evaluation: baselineComparison is non-empty');
  if (artifact.leakageChecked === true) checks.push('evaluation: leakageChecked is true');
  if (artifact.overfittingReviewed === true) checks.push('evaluation: overfittingReviewed is true');
  if (artifact.testSetUsedForTuning === false) checks.push('evaluation: testSetUsedForTuning is false');
  if (isInteger(testRows) && testRows >= 1) checks.push('evaluation: testRows is a positive integer');
  return {
    metrics: {
      primaryMetric: primaryMetric ?? null,
      direction,
      testScore: testScore ?? null,
      baselineTestScore: baselineTestScore ?? null,
      bestModel: bestModel ?? null,
      testRows: testRows ?? null,
      improvement: isFiniteNumber(testScore) && isFiniteNumber(baselineTestScore) ? testScore - baselineTestScore : null,
    },
  };
}

function isScriptArtifact(entry) {
  const lower = entry.normalized.toLowerCase();
  const extension = path.posix.extname(lower);
  const base = path.posix.basename(lower);
  if (['.py', '.r', '.ipynb', '.sh', '.ps1', '.bat', '.cmd', '.js', '.mjs', '.cjs', '.jl', '.sql', '.rb', '.pl', '.scala', '.java'].includes(extension)) return true;
  return /(script|train|pipeline|preprocess|prepare|evaluate|evaluation|feature|code|run|脚本|训练|建模|评估)/.test(base);
}

function isModelArtifact(entry) {
  if (isScriptArtifact(entry)) return false;
  const lower = entry.normalized.toLowerCase();
  const extension = path.posix.extname(lower);
  const base = path.posix.basename(lower);
  if (['.pkl', '.pickle', '.joblib', '.model', '.onnx', '.pt', '.pth', '.h5', '.keras', '.bin', '.sav', '.safetensors', '.pmml', '.mlmodel', '.weights'].includes(extension)) return true;
  return /(model|模型)/.test(base) || lower.split('/').some(part => /(^|[-_])(models?|模型)([-_]|$)/.test(part));
}

async function validateDelivery(errors, artifact, checks, context) {
  const reportInfo = await validateWorkspaceFile(errors, artifact.reportPath, {
    field: 'reportPath', workspaceReal: context.workspaceReal, requireNonEmpty: true, readText: true,
  });
  if (reportInfo) checks.push(`delivery: reportPath is a non-empty workspace file (${reportInfo.characters} characters)`);
  const artifactInfos = [];
  if (!Array.isArray(artifact.artifacts)) {
    errors.add('artifacts', artifact.artifacts === undefined ? 'REQUIRED' : 'INVALID_TYPE', 'must be an array of relative workspace file paths');
  } else if (artifact.artifacts.length === 0) {
    errors.add('artifacts', 'EMPTY', 'must list model, script, and report files');
  } else {
    for (let index = 0; index < artifact.artifacts.length; index += 1) {
      const info = await validateWorkspaceFile(errors, artifact.artifacts[index], {
        field: `artifacts[${index}]`, workspaceReal: context.workspaceReal,
      });
      if (info) artifactInfos.push(info);
    }
    checks.push(`delivery: ${artifactInfos.length} artifact paths exist inside the workspace`);
    const reportKey = reportInfo ? reportInfo.normalized.toLowerCase() : null;
    const keys = new Set(artifactInfos.map(info => info.normalized.toLowerCase()));
    const others = artifactInfos.filter(info => info.normalized.toLowerCase() !== reportKey);
    if (reportKey && !keys.has(reportKey)) {
      errors.add('artifacts', 'REPORT_ARTIFACT_MISSING', 'must include reportPath among artifacts');
    }
    if (!others.some(isModelArtifact)) {
      errors.add('artifacts', 'MODEL_ARTIFACT_MISSING', 'must include a model artifact path');
    }
    if (!others.some(isScriptArtifact)) {
      errors.add('artifacts', 'SCRIPT_ARTIFACT_MISSING', 'must include a script artifact path');
    }
    if (reportKey && keys.has(reportKey) && others.some(isModelArtifact) && others.some(isScriptArtifact)) {
      checks.push('delivery: artifacts include model, script, and report files');
    }
  }
  const summary = requiredText(errors, artifact, 'summary', { max: 20000 });
  if (summary) checks.push('delivery: summary is a non-empty string');
  const reproducibility = artifact.reproducibility;
  if (reproducibility === undefined) {
    errors.add('reproducibility', 'REQUIRED', 'is required');
  } else if (typeof reproducibility === 'string') {
    if (!reproducibility.trim()) errors.add('reproducibility', 'EMPTY', 'must be a non-empty string, array, or object');
    else if (reproducibility.length > 10000) errors.add('reproducibility', 'TOO_LONG', 'must contain at most 10000 characters');
    else checks.push('delivery: reproducibility instructions are present');
  } else if (!isNonEmptyContainer(reproducibility)) {
    errors.add('reproducibility', 'INVALID_TYPE', 'must be a non-empty string, array, or object');
  } else {
    checks.push('delivery: reproducibility instructions are present');
  }
  return {
    metrics: {
      reportPath: reportInfo?.normalized ?? null,
      reportCharacters: reportInfo?.characters ?? null,
      artifactCount: artifactInfos.length,
      reproducibilityType: Array.isArray(reproducibility) ? 'array' : typeof reproducibility,
    },
  };
}

/**
 * Validate one stage artifact. Filesystem-backed stages require context.workspace
 * (or context.workspaceReal). Cross-stage checks consume context.state metrics.
 *
 * @param {string|number} stageInput canonical id or alias
 * @param {unknown} artifact parsed JSON value or equivalent plain object
 * @param {{workspace?: string, workspaceReal?: string, state?: object}} [context]
 * @returns {Promise<{valid: boolean, stage: string|null, errors: Array<{field:string,code:string,message:string}>, checks: string[], metrics: object, summary?: string}>}
 */
export async function validateStageArtifact(stageInput, artifact, context = {}) {
  const stage = resolveStage(stageInput);
  if (!stage) {
    return {
      valid: false, stage: null,
      errors: [{ field: 'stage', code: 'INVALID_STAGE', message: 'stage: must be one of goal, eda, preparation, modeling, evaluation, delivery (or a supported alias)' }],
      checks: [], metrics: {},
    };
  }
  const errors = new ValidationErrors();
  const checks = [];
  if (!isRecord(artifact)) {
    errors.add('$', 'INVALID_TYPE', 'artifact must be a JSON object');
    return { valid: false, stage, errors: errors.items, checks, metrics: {} };
  }
  const rawContext = typeof context === 'string' ? { workspace: context } : (isRecord(context) ? context : {});
  let workspaceReal = isNonEmptyString(rawContext.workspaceReal) ? rawContext.workspaceReal : undefined;
  if (!workspaceReal && isNonEmptyString(rawContext.workspace)) {
    try {
      workspaceReal = await fs.realpath(path.resolve(rawContext.workspace.trim()));
    } catch {
      workspaceReal = undefined;
    }
  }
  const normalizedContext = {
    ...rawContext,
    workspaceReal,
    state: isRecord(rawContext.state) ? rawContext.state : undefined,
  };
  let outcome;
  switch (stage) {
    case 'goal': outcome = await validateGoal(errors, artifact, checks, normalizedContext); break;
    case 'eda': outcome = await validateEda(errors, artifact, checks, normalizedContext); break;
    case 'preparation': outcome = await validatePreparation(errors, artifact, checks, normalizedContext); break;
    case 'modeling': outcome = await validateModeling(errors, artifact, checks, normalizedContext); break;
    case 'evaluation': outcome = await validateEvaluation(errors, artifact, checks, normalizedContext); break;
    case 'delivery': outcome = await validateDelivery(errors, artifact, checks, normalizedContext); break;
    default: outcome = { metrics: {} };
  }
  const result = { valid: false, stage, errors: [], checks: [], metrics: outcome.metrics ?? {} };
  captureOptionalSummary(errors, artifact, result, { required: stage === 'delivery' });
  result.errors = errors.items;
  result.valid = errors.items.length === 0;
  if (result.valid) result.checks = checks;
  if (result.summary === undefined) delete result.summary;
  return result;
}

function asArgs(args) {
  return isRecord(args) ? args : {};
}

function runtimeCwd(runtime) {
  return isRecord(runtime) && isNonEmptyString(runtime.cwd) ? path.resolve(runtime.cwd) : process.cwd();
}

async function prepareWorkspace(rawWorkspace, { cwd, create }) {
  let requested;
  if (rawWorkspace === undefined) {
    requested = cwd;
  } else {
    if (typeof rawWorkspace !== 'string' || rawWorkspace.trim().length === 0 || rawWorkspace.includes('\0')) {
      throw new WorkflowError('INVALID_WORKSPACE', 'workspace must be a non-empty filesystem path.', { field: 'workspace' });
    }
    requested = rawWorkspace.trim();
  }
  const absolute = path.resolve(cwd, requested);
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch (error) {
    if (error?.code === 'ENOENT' && !create) return { missing: true, workspace: absolute, workspaceReal: null };
    if (error?.code === 'ENOENT' && create) {
      try {
        await fs.mkdir(absolute, { recursive: true });
        stat = await fs.stat(absolute);
      } catch (mkdirError) {
        throw new WorkflowError('INVALID_WORKSPACE', 'workspace could not be created.', { workspace: absolute, cause: mkdirError?.code ?? 'filesystem error' });
      }
    } else {
      throw new WorkflowError('INVALID_WORKSPACE', 'workspace could not be accessed.', { workspace: absolute, cause: error?.code ?? 'filesystem error' });
    }
  }
  if (!stat.isDirectory()) {
    throw new WorkflowError('INVALID_WORKSPACE', 'workspace must be a directory.', { workspace: absolute });
  }
  let real;
  try {
    real = await fs.realpath(absolute);
  } catch (error) {
    throw new WorkflowError('INVALID_WORKSPACE', 'workspace could not be resolved.', { workspace: absolute, cause: error?.code ?? 'filesystem error' });
  }
  return { missing: false, workspace: absolute, workspaceReal: real };
}

async function internalDirectory(workspaceReal, relative, { create = false } = {}) {
  let current = workspaceReal;
  for (const segment of relative.split('/')) {
    const candidate = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT' && create) {
        try {
          await fs.mkdir(candidate);
          stat = await fs.lstat(candidate);
        } catch (mkdirError) {
          throw new WorkflowError('STATE_PERSIST_FAILED', 'workflow directory could not be created.', { path: relative, cause: mkdirError?.code ?? 'filesystem error' });
        }
      } else if (error?.code === 'ENOENT') {
        return null;
      } else {
        throw new WorkflowError('STATE_UNREADABLE', 'workflow directory could not be inspected.', { path: relative, cause: error?.code ?? 'filesystem error' });
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WorkflowError('PATH_OUTSIDE_WORKSPACE', 'workflow directories must not be symbolic links or files.', { path: relative });
    }
    current = candidate;
  }
  return current;
}

function assertState(condition, reason) {
  if (!condition) throw new WorkflowError('STATE_INVALID', 'Persisted workflow state is invalid.', { reason });
}

function isValidTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function validateLoadedState(state) {
  assertState(isRecord(state), 'state must be an object');
  assertState(state.schemaVersion === 1, 'schemaVersion must be 1');
  assertState(isNonEmptyString(state.projectId), 'projectId must be a non-empty string');
  assertState(isNonEmptyString(state.title, 200), 'title must be a non-empty string of at most 200 characters');
  assertState(isValidTimestamp(state.createdAt), 'createdAt must be an ISO timestamp');
  assertState(isValidTimestamp(state.updatedAt), 'updatedAt must be an ISO timestamp');
  assertState(state.status === 'in_progress' || state.status === 'completed', 'status must be in_progress or completed');
  assertState(state.currentStage === 'completed' || STAGE_IDS.includes(state.currentStage), 'currentStage must be a canonical stage or completed');
  assertState(isRecord(state.stages), 'stages must be an object');
  assertState(Array.isArray(state.history), 'history must be an array');
  const activeIndex = state.currentStage === 'completed' ? STAGES.length : STAGE_IDS.indexOf(state.currentStage);
  for (const def of STAGES) {
    const item = state.stages[def.id];
    assertState(isRecord(item), `stage ${def.id} must be an object`);
    assertState(item.order === def.order, `stage ${def.id} order mismatch`);
    assertState(isNonEmptyString(item.title), `stage ${def.id} title is invalid`);
    assertState(item.artifactPath === def.artifactPath, `stage ${def.id} artifactPath mismatch`);
    assertState(['pending', 'in_progress', 'accepted'].includes(item.status), `stage ${def.id} status is invalid`);
    assertState(item.submittedAt === null || isValidTimestamp(item.submittedAt), `stage ${def.id} submittedAt is invalid`);
    assertState(item.acceptedAt === null || isValidTimestamp(item.acceptedAt), `stage ${def.id} acceptedAt is invalid`);
    if (item.summary !== undefined) assertState(typeof item.summary === 'string', `stage ${def.id} summary must be a string`);
    if (item.metrics !== undefined) assertState(isRecord(item.metrics), `stage ${def.id} metrics must be an object`);
    if (item.checks !== undefined) assertState(Array.isArray(item.checks) && item.checks.every(check => typeof check === 'string'), `stage ${def.id} checks must be strings`);
    if (item.lastFailure !== undefined) assertState(isRecord(item.lastFailure), `stage ${def.id} lastFailure must be an object`);
    if (item.status === 'accepted') {
      assertState(isValidTimestamp(item.submittedAt) && isValidTimestamp(item.acceptedAt), `accepted stage ${def.id} needs submission and acceptance timestamps`);
    } else {
      assertState(item.status === 'pending' ? item.acceptedAt === null : item.acceptedAt === null, `non-accepted stage ${def.id} must not have acceptedAt`);
    }
  }
  if (state.status === 'completed') {
    assertState(state.currentStage === 'completed', 'completed state requires currentStage completed');
    assertState(isValidTimestamp(state.completedAt), 'completed state requires completedAt');
    assertState(STAGES.every(def => state.stages[def.id].status === 'accepted'), 'completed state requires all stages accepted');
  } else {
    assertState(state.currentStage !== 'completed', 'in-progress state requires an active stage');
    assertState(state.completedAt === null, 'in-progress state must have completedAt null');
    for (const def of STAGES) {
      const expected = def.order < activeIndex + 1 ? 'accepted' : (def.order === activeIndex + 1 ? 'in_progress' : 'pending');
      assertState(state.stages[def.id].status === expected, `stage ${def.id} status is inconsistent with currentStage`);
    }
  }
  assertState(state.history.every(entry => isRecord(entry)), 'history entries must be objects');
  if (state.lastRejection !== undefined) assertState(isRecord(state.lastRejection), 'lastRejection must be an object');
}

async function readStateFromInfo(info) {
  if (info.missing || !info.workspaceReal) return null;
  const workflowDir = await internalDirectory(info.workspaceReal, '.dm-workflow', { create: false });
  if (!workflowDir) return null;
  const statePath = path.join(workflowDir, 'state.json');
  let stat;
  try {
    stat = await fs.lstat(statePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new WorkflowError('STATE_UNREADABLE', 'Persisted workflow state could not be inspected.', { cause: error?.code ?? 'filesystem error' });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new WorkflowError('PATH_OUTSIDE_WORKSPACE', 'state.json must be a regular file, not a link or directory.', { path: STATE_RELATIVE_PATH });
  }
  let text;
  try {
    text = await fs.readFile(statePath, 'utf8');
  } catch (error) {
    throw new WorkflowError('STATE_UNREADABLE', 'Persisted workflow state could not be read.', { cause: error?.code ?? 'filesystem error' });
  }
  let state;
  try {
    state = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new WorkflowError('STATE_INVALID', 'Persisted workflow state is not valid JSON.', { reason: error instanceof Error ? error.message : 'JSON parse error' });
  }
  validateLoadedState(state);
  return state;
}

/**
 * Read and validate persisted state without modifying it.
 * Returns null when the project has not been initialized; throws WorkflowError
 * for structurally invalid or unreadable state.
 *
 * @param {string} [workspace]
 * @returns {Promise<object|null>}
 */
export async function readState(workspace = process.cwd()) {
  const info = await prepareWorkspace(workspace, { cwd: process.cwd(), create: false });
  return readStateFromInfo(info);
}

async function writeStateAtomic(workspaceReal, state) {
  let workflowDir;
  try {
    workflowDir = await internalDirectory(workspaceReal, '.dm-workflow', { create: true });
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError('STATE_PERSIST_FAILED', 'workflow directory could not be prepared.', { cause: error?.code ?? 'filesystem error' });
  }
  const target = path.join(workflowDir, 'state.json');
  try {
    const existing = await fs.lstat(target).catch(error => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new WorkflowError('PATH_OUTSIDE_WORKSPACE', 'state.json must be a regular file, not a link or directory.', { path: STATE_RELATIVE_PATH });
    }
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError('STATE_PERSIST_FAILED', 'state.json could not be inspected before writing.', { cause: error?.code ?? 'filesystem error' });
  }
  const temp = path.join(workflowDir, `.state.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temp, 'wx');
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temp, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError('STATE_PERSIST_FAILED', 'workflow state could not be persisted atomically.', { cause: error?.code ?? 'filesystem error' });
  }
}

const workspaceLocks = new Map();

async function withWorkspaceLock(key, task) {
  const lockKey = process.platform === 'win32' ? key.toLowerCase() : key;
  const previous = workspaceLocks.get(lockKey) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  workspaceLocks.set(lockKey, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (workspaceLocks.get(lockKey) === tail) workspaceLocks.delete(lockKey);
  }
}

function allowedForState(state) {
  return state.currentStage === 'completed' ? [] : [state.currentStage];
}

function nextHistorySequence(state) {
  return state.history.reduce((max, entry) => Math.max(max, Number.isInteger(entry?.sequence) ? entry.sequence : 0), 0) + 1;
}

function appendHistory(state, entry) {
  state.history.push(entry);
  if (state.history.length > HISTORY_LIMIT) state.history.splice(0, state.history.length - HISTORY_LIMIT);
}

function normalizeTitle(raw, fallback) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string') throw new WorkflowError('INVALID_ARGUMENT', 'title must be a non-empty string.', { field: 'title' });
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new WorkflowError('INVALID_ARGUMENT', 'title must be a non-empty string.', { field: 'title' });
  if (raw.length > 200) throw new WorkflowError('INVALID_ARGUMENT', 'title must contain at most 200 characters.', { field: 'title' });
  return trimmed;
}

async function initProjectCore(args, runtime) {
  const input = asArgs(args);
  const cwd = runtimeCwd(runtime);
  const info = await prepareWorkspace(input.workspace, { cwd, create: true });
  return withWorkspaceLock(info.workspaceReal, async () => {
    const existing = await readStateFromInfo(info);
    if (existing) {
      return {
        ok: false,
        currentStage: existing.currentStage,
        status: existing.status,
        error: {
          code: 'ALREADY_INITIALIZED',
          message: 'This workspace already contains an initialized data-mining workflow; state was not overwritten.',
          details: { currentStage: existing.currentStage, status: existing.status, workspace: info.workspaceReal },
          allowedActions: ['dm_get_status', 'dm_submit_stage'],
        },
      };
    }
    const title = normalizeTitle(input.title, 'Untitled data mining project');
    const now = new Date().toISOString();
    const stages = {};
    for (const def of STAGES) {
      stages[def.id] = {
        order: def.order,
        title: def.title,
        status: def.order === 1 ? 'in_progress' : 'pending',
        artifactPath: def.artifactPath,
        submittedAt: null,
        acceptedAt: null,
      };
    }
    const state = {
      schemaVersion: 1,
      projectId: randomUUID(),
      title,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      currentStage: 'goal',
      status: 'in_progress',
      stages,
      history: [],
    };
    await writeStateAtomic(info.workspaceReal, state);
    return {
      ok: true,
      created: true,
      workspace: info.workspaceReal,
      statePath: STATE_RELATIVE_PATH,
      artifactsDir: ARTIFACTS_RELATIVE_DIR,
      currentStage: state.currentStage,
      status: state.status,
      state,
    };
  });
}

/**
 * Initialize a workflow. Never overwrites an existing state file.
 * @param {{workspace?: string, title?: string}} [args]
 * @param {{cwd?: string}} [runtime]
 */
export async function initProject(args = {}, runtime = {}) {
  try {
    return await initProjectCore(args, runtime);
  } catch (error) {
    return failureFrom(error);
  }
}

async function readFixedArtifact(info, def) {
  const artifactsDir = await internalDirectory(info.workspaceReal, '.dm-workflow/artifacts', { create: false });
  if (!artifactsDir) throw new WorkflowError('MISSING_ARTIFACT', 'Required stage artifact does not exist.', { stage: def.id, artifactPath: def.artifactPath });
  const candidate = path.join(artifactsDir, def.artifact);
  let realPath;
  try {
    realPath = await fs.realpath(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new WorkflowError('MISSING_ARTIFACT', 'Required stage artifact does not exist.', { stage: def.id, artifactPath: def.artifactPath });
    }
    throw new WorkflowError('ARTIFACT_READ_FAILED', 'Required stage artifact could not be resolved.', { stage: def.id, artifactPath: def.artifactPath, cause: error?.code ?? 'filesystem error' });
  }
  if (isOutside(info.workspaceReal, realPath)) {
    throw new WorkflowError('PATH_OUTSIDE_WORKSPACE', 'Stage artifact must remain inside the workspace after symlink resolution.', { stage: def.id, field: def.artifactPath });
  }
  const stateFile = path.join(info.workspaceReal, '.dm-workflow', 'state.json');
  if (isSamePath(realPath, stateFile) || isSamePath(candidate, stateFile)) {
    throw new WorkflowError('PATH_OUTSIDE_WORKSPACE', 'state.json cannot be used as a stage artifact.', { stage: def.id, field: def.artifactPath });
  }
  let stat;
  try {
    stat = await fs.stat(realPath);
  } catch (error) {
    throw new WorkflowError('ARTIFACT_READ_FAILED', 'Stage artifact could not be inspected.', { stage: def.id, artifactPath: def.artifactPath, cause: error?.code ?? 'filesystem error' });
  }
  if (!stat.isFile()) {
    throw new WorkflowError('ARTIFACT_READ_FAILED', 'Stage artifact must be a regular file.', { stage: def.id, artifactPath: def.artifactPath });
  }
  let text;
  try {
    text = await fs.readFile(realPath, 'utf8');
  } catch (error) {
    throw new WorkflowError('ARTIFACT_READ_FAILED', 'Stage artifact could not be read.', { stage: def.id, artifactPath: def.artifactPath, cause: error?.code ?? 'filesystem error' });
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new WorkflowError('ARTIFACT_INVALID_JSON', 'Stage artifact is not valid JSON.', {
      stage: def.id, artifactPath: def.artifactPath, reason: error instanceof Error ? error.message : 'JSON parse error',
    });
  }
}

function artifactIndex(state) {
  return STAGES.filter(def => state.stages[def.id].status === 'accepted').map(def => ({
    stage: def.id,
    artifactPath: state.stages[def.id].artifactPath,
    submittedAt: state.stages[def.id].submittedAt,
    acceptedAt: state.stages[def.id].acceptedAt,
  }));
}

async function submitStageCore(args, runtime) {
  const input = asArgs(args);
  const cwd = runtimeCwd(runtime);
  const info = await prepareWorkspace(input.workspace, { cwd, create: false });
  if (info.missing) {
    throw new WorkflowError('PROJECT_NOT_INITIALIZED', 'No data-mining workflow is initialized in this workspace. Call dm_init_project first.', {
      workspace: info.workspace, expectedStatePath: STATE_RELATIVE_PATH,
    }, ['dm_init_project']);
  }
  return withWorkspaceLock(info.workspaceReal, async () => {
    const state = await readStateFromInfo(info);
    if (!state) {
      throw new WorkflowError('PROJECT_NOT_INITIALIZED', 'No data-mining workflow is initialized in this workspace. Call dm_init_project first.', {
        workspace: info.workspaceReal, expectedStatePath: STATE_RELATIVE_PATH,
      }, ['dm_init_project']);
    }
    const requestedRaw = input.stage;
    const stage = resolveStage(requestedRaw);
    if (!stage) {
      throw new WorkflowError('INVALID_STAGE', 'Unknown workflow stage. Use goal, eda, preparation, modeling, evaluation, delivery, its 1-6 number, or its Chinese name.', {
        requestedStage: requestedRaw === undefined ? null : requestedRaw,
        allowedStages: [...STAGE_IDS],
      }, allowedForState(state));
    }
    const def = DEFINITIONS[stage];
    const currentOrder = state.currentStage === 'completed' ? STAGES.length + 1 : DEFINITIONS[state.currentStage].order;
    if (def.order < currentOrder) {
      throw new WorkflowError('STAGE_ALREADY_ACCEPTED', `Stage "${stage}" has already been accepted or passed; workflow state cannot move backwards.`, {
        expected: state.currentStage,
        expectedStage: state.currentStage,
        currentStage: state.currentStage,
        requestedStage: stage,
        stageStatus: state.stages[stage].status,
      }, allowedForState(state));
    }
    if (def.order > currentOrder) {
      const blockedStage = state.currentStage;
      throw new WorkflowError('STAGE_SKIPPED', `Stage "${stage}" cannot be submitted before "${blockedStage}" is accepted.`, {
        expected: blockedStage,
        expectedStage: blockedStage,
        currentStage: blockedStage,
        requestedStage: stage,
        blockedBy: {
          stage: blockedStage,
          status: state.stages[blockedStage]?.status ?? null,
          order: state.stages[blockedStage]?.order ?? null,
        },
      }, allowedForState(state));
    }
    if (state.currentStage !== stage || state.status === 'completed') {
      throw new WorkflowError('OUT_OF_ORDER', 'Workflow stage is out of order with the persisted state.', {
        expected: state.currentStage, requestedStage: stage,
      }, allowedForState(state));
    }
    const artifact = await readFixedArtifact(info, def);
    const validation = await validateStageArtifact(stage, artifact, {
      workspace: info.workspaceReal, workspaceReal: info.workspaceReal, state,
    });
    const now = new Date().toISOString();
    if (!validation.valid) {
      const errors = validation.errors;
      const sequence = nextHistorySequence(state);
      const item = state.stages[stage];
      item.lastFailure = { at: now, artifactPath: def.artifactPath, errorCount: errors.length, errors };
      state.lastRejection = { stage, at: now, errorCount: errors.length, errors };
      state.updatedAt = now;
      appendHistory(state, {
        sequence, timestamp: now, stage, action: 'submit', result: 'rejected',
        artifactPath: def.artifactPath, errorCount: errors.length, errors,
      });
      await writeStateAtomic(info.workspaceReal, state);
      return {
        ok: false,
        stage,
        currentStage: state.currentStage,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Stage "${stage}" artifact validation failed with ${errors.length} error(s).`,
          details: { stage, artifactPath: def.artifactPath, errors },
          allowedActions: allowedForState(state),
        },
      };
    }
    const item = state.stages[stage];
    item.status = 'accepted';
    item.submittedAt = now;
    item.acceptedAt = now;
    item.checks = validation.checks;
    item.metrics = validation.metrics;
    if (validation.summary !== undefined) item.summary = validation.summary;
    else delete item.summary;
    delete item.lastFailure;
    delete state.lastRejection;
    const nextDef = def.order < STAGES.length ? STAGES[def.order] : null;
    if (nextDef) {
      state.currentStage = nextDef.id;
      state.status = 'in_progress';
      state.completedAt = null;
      state.stages[nextDef.id].status = 'in_progress';
    } else {
      state.currentStage = 'completed';
      state.status = 'completed';
      state.completedAt = now;
    }
    state.updatedAt = now;
    const sequence = nextHistorySequence(state);
    appendHistory(state, {
      sequence, timestamp: now, stage, action: 'submit', result: 'accepted',
      artifactPath: def.artifactPath, checks: validation.checks.length, metrics: validation.metrics,
    });
    await writeStateAtomic(info.workspaceReal, state);
    const result = {
      ok: true,
      previousStage: stage,
      stage,
      artifactPath: def.artifactPath,
      status: state.status,
      currentStage: state.currentStage,
      nextStage: nextDef?.id ?? null,
      completed: state.status === 'completed',
      checks: validation.checks,
      metrics: validation.metrics,
      artifacts: artifactIndex(state),
      state,
    };
    if (validation.summary !== undefined) result.summary = validation.summary;
    if (stage === 'delivery') {
      result.deliveryArtifacts = [...artifact.artifacts];
      result.reportPath = validation.metrics.reportPath;
    }
    return result;
  });
}

/**
 * Submit the current stage's fixed JSON artifact for validation and advancement.
 * @param {{stage: string|number, workspace?: string}} [args]
 * @param {{cwd?: string}} [runtime]
 */
export async function submitStage(args = {}, runtime = {}) {
  try {
    return await submitStageCore(args, runtime);
  } catch (error) {
    return failureFrom(error);
  }
}

async function artifactExists(info, def) {
  try {
    const real = await fs.realpath(path.join(info.workspaceReal, def.artifactPath));
    if (isOutside(info.workspaceReal, real)) return false;
    const stat = await fs.stat(real);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function buildStatus(info, state) {
  const stages = {};
  for (const def of STAGES) {
    const item = state.stages[def.id];
    stages[def.id] = {
      ...item,
      artifact: def.artifact,
      artifactExists: await artifactExists(info, def),
      requiredFields: [...def.required],
    };
  }
  const actionable = state.currentStage === 'completed' ? null : state.currentStage;
  const actionableDef = actionable ? DEFINITIONS[actionable] : null;
  const nextAction = actionableDef ? {
    tool: 'dm_submit_stage',
    arguments: { stage: actionableDef.id },
    stage: actionableDef.id,
    artifactPath: actionableDef.artifactPath,
    requiredFields: [...actionableDef.required],
    message: `Write or update ${actionableDef.artifactPath}, then call dm_submit_stage with stage "${actionableDef.id}".`,
  } : null;
  return {
    ok: true,
    workspace: info.workspaceReal,
    statePath: STATE_RELATIVE_PATH,
    artifactsDir: ARTIFACTS_RELATIVE_DIR,
    schemaVersion: state.schemaVersion,
    projectId: state.projectId,
    title: state.title,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    completedAt: state.completedAt,
    currentStage: state.currentStage,
    status: state.status,
    nextStage: actionable,
    followingStage: actionableDef ? getNextStage(actionableDef.id) : null,
    completed: state.status === 'completed',
    stages,
    nextAction,
    nextActions: nextAction ? [nextAction] : [],
    validationRules: VALIDATION_RULES,
    historyCount: state.history.length,
    history: state.history,
  };
}

async function getStatusCore(args, runtime) {
  const input = asArgs(args);
  const cwd = runtimeCwd(runtime);
  const info = await prepareWorkspace(input.workspace, { cwd, create: false });
  if (info.missing) {
    throw new WorkflowError('PROJECT_NOT_INITIALIZED', 'No data-mining workflow is initialized in this workspace. Call dm_init_project first.', {
      workspace: info.workspace, expectedStatePath: STATE_RELATIVE_PATH,
    }, ['dm_init_project']);
  }
  const state = await readStateFromInfo(info);
  if (!state) {
    throw new WorkflowError('PROJECT_NOT_INITIALIZED', 'No data-mining workflow is initialized in this workspace. Call dm_init_project first.', {
      workspace: info.workspaceReal, expectedStatePath: STATE_RELATIVE_PATH,
    }, ['dm_init_project']);
  }
  return buildStatus(info, state);
}

/**
 * Read current status, required artifact fields, validation rules, and the next action.
 * @param {{workspace?: string}} [args]
 * @param {{cwd?: string}} [runtime]
 */
export async function getStatus(args = {}, runtime = {}) {
  try {
    return await getStatusCore(args, runtime);
  } catch (error) {
    return failureFrom(error);
  }
}

/**
 * Read-only, non-throwing snapshot intended for pre-step guards. Consumers can
 * fail open when ok is false. Does not create directories or modify state.
 * @param {string|{workspace?: string}} [workspace]
 */
export async function getGuardSnapshot(workspace = process.cwd()) {
  const args = typeof workspace === 'string' ? { workspace } : (isRecord(workspace) ? workspace : {});
  const status = await getStatus(args);
  if (!status.ok) {
    return {
      ok: false,
      initialized: false,
      code: status.error.code,
      error: status.error,
      nextActions: status.error.allowedActions ?? [],
    };
  }
  return {
    ok: true,
    initialized: true,
    workspace: status.workspace,
    projectId: status.projectId,
    title: status.title,
    status: status.status,
    currentStage: status.currentStage,
    nextStage: status.nextStage,
    completed: status.completed,
    canonicalStage: status.currentStage,
    stageOrder: [...STAGE_IDS],
    stages: STAGES.map(def => ({
      ...status.stages[def.id],
      id: def.id,
      required: [...def.required],
      requiredFields: [...def.required],
    })),
    nextAction: status.nextAction,
    nextActions: status.nextActions,
  };
}
