/**
 * Раздел «Прогоны»: история и ручные действия над harness-workflow.
 *
 * Здесь нет бизнес-логики dispatch/publish: консоль только вызывает
 * существующие GitHub Actions workflows (workflow_dispatch/cancel) и пишет
 * комментарии (`/harness retry` к задаче, audit-запись в issue #15).
 * Токен OAuth-сессии уходит только в Authorization header.
 */

import { parseTargetManifest } from './dashboard';

const GITHUB_API_URL = 'https://api.github.com';

/** Репозиторий задач harness: issues, retry-комментарии и audit-дневник. */
export const CORE_REPO = 'free-autonomy-harness/harness-core';

/** Audit-дневник harness (issue, в который консоль пишет каждое действие). */
export const AUDIT_ISSUE_NUMBER = 15;

/** Команда retry: комментарий к задаче запускает существующий контур харнеса. */
export const RETRY_COMMENT_BODY = '/harness retry';

/** Маркер audit-записей консоли; не совпадает с harness-маркерами. */
export const AUDIT_COMMENT_MARKER = '<!-- console-audit v1 -->';

/** Имена существующих harness-workflow (как в GitHub Actions UI). */
export const WORKFLOW_NAMES = {
  dispatch: 'core / dispatch',
  publish: 'core / publish',
  agent: 'work / agent',
  testUser: 'work / test-user',
} as const;

export type WorkflowKey = keyof typeof WORKFLOW_NAMES;

/** Какие workflow консоль может запускать вручную (agent — только история). */
export const DISPATCHABLE_WORKFLOW_KEYS = ['dispatch', 'publish', 'testUser'] as const satisfies readonly WorkflowKey[];

export type DispatchableWorkflowKey = (typeof DISPATCHABLE_WORKFLOW_KEYS)[number];

/** Алиасы target-манифестов, в репозиториях которых ищем harness-workflow. */
export const WORKFLOW_SOURCE_ALIASES = ['core', 'work'] as const;

export const RUNS_HISTORY_LIMIT = 15;

const WORKFLOWS_PAGE_SIZE = 100;

export interface WorkflowInput {
  name: string;
  required: boolean;
  defaultValue: string | null;
  type: string;
  /** Допустимые значения для type: choice (из live-файла workflow). */
  options?: string[];
}

export interface ResolvedWorkflow {
  key: WorkflowKey;
  name: string;
  repo: string;
  workflowId: number;
  path: string;
  state: string;
}

export interface RunRecord {
  id: number;
  runNumber: number;
  workflowName: string;
  repo: string;
  status: string;
  conclusion: string | null;
  displayTitle: string;
  target: string | null;
  issue: number | null;
  htmlUrl: string;
  createdAt: string;
  event: string;
}

export interface RunHistoryResult {
  runs: RunRecord[];
  errors: string[];
}

export interface WorkflowListItem {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface ResolvedCatalog {
  workflows: ResolvedWorkflow[];
  notes: string[];
  /**
   * Явные ошибки каталога (недоступный target-манифест и т.п.). В отличие от
   * notes их показывают как alert: частичный каталог не должен выглядеть полным.
   */
  errors: string[];
}

export interface OperatorStatus {
  isOperator: boolean;
  defaultBranch: string;
  note: string | null;
}

export interface InputsSchemaResult {
  schema: WorkflowInput[] | null;
  /** 'workflow' — inputs прочитаны из live-файла workflow, 'fallback' — не удалось. */
  source: 'workflow' | 'fallback';
  note: string | null;
}

export type DispatchPayloadResult =
  | { ok: true; inputs: Record<string, string> }
  | { ok: false; errors: string[] };

export type WorkflowActionResult =
  | {
      ok: true;
      /** Ссылка для audit-записи: runs-страница workflow, run или комментарий. */
      link: string;
      detail: string;
    }
  | {
      ok: false;
      kind: 'validation' | 'github' | 'network' | 'response';
      message: string;
      status?: number;
    };

export interface AuditEntry {
  actor: string;
  action: 'dispatch' | 'cancel' | 'retry';
  workflow: string;
  repo?: string | null;
  runId?: number | null;
  issue?: number | null;
  target?: string | null;
  link?: string | null;
  at: string;
}

export interface RunsRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

/**
 * Fallback-схемы inputs, если live-файл workflow недоступен или не распарсен.
 * Синхронизированы с живыми workflow (2026-12-14): core / dispatch, core /
 * publish и work / test-user. Это именно запасная копия: при source=fallback
 * консоль предупреждает и требует подтверждения перед запуском.
 */
export const FALLBACK_INPUT_SCHEMAS: Record<WorkflowKey, WorkflowInput[]> = {
  dispatch: [
    { name: 'reason', required: false, defaultValue: null, type: 'string' },
  ],
  publish: [
    { name: 'target', required: true, defaultValue: null, type: 'string' },
    { name: 'issue', required: true, defaultValue: null, type: 'string' },
    { name: 'run_id', required: true, defaultValue: null, type: 'string' },
    { name: 'work_repo', required: true, defaultValue: null, type: 'string' },
    { name: 'force_merge', required: false, defaultValue: 'false', type: 'boolean' },
  ],
  agent: [],
  testUser: [
    { name: 'live_url', required: true, defaultValue: null, type: 'string' },
    { name: 'issue_repo', required: true, defaultValue: 'free-autonomy-harness/harness-core', type: 'string' },
    { name: 'issue', required: true, defaultValue: null, type: 'string' },
    { name: 'spec_repo', required: false, defaultValue: null, type: 'string' },
    { name: 'spec_branch', required: false, defaultValue: 'main', type: 'string' },
    { name: 'target_alias', required: false, defaultValue: null, type: 'string' },
    { name: 'merge_spec', required: false, defaultValue: 'false', type: 'boolean' },
    { name: 'diary_issue', required: false, defaultValue: null, type: 'string' },
    { name: 'dry_run', required: false, defaultValue: 'false', type: 'boolean' },
  ],
};

// ---------------------------------------------------------------------------
// Чистые мапперы
// ---------------------------------------------------------------------------

/**
 * Достаёт target/issue из display_title прогона. Харнес называет прогоны в
 * форматах «console #66», «[console] …», «#66», «target=console issue=66»;
 * парсер толерантен и не падает на чужих заголовках.
 */
export function parseRunTargetIssue(displayTitle: string): { target: string | null; issue: number | null } {
  const title = displayTitle.trim();
  if (title === '') return { target: null, issue: null };

  let target: string | null = null;
  let issue: number | null = null;

  const bracket = /\[([a-z0-9][a-z0-9_-]*)\]/i.exec(title);
  if (bracket !== null) target = bracket[1]!.toLowerCase();

  const pair = /\b([a-z][a-z0-9_-]*)\s*#\s*(\d+)\b/i.exec(title);
  if (pair !== null) {
    if (target === null) target = pair[1]!.toLowerCase();
    issue = Number(pair[2]);
  }
  if (issue === null) {
    const bare = /\B#\s*(\d+)\b/.exec(title);
    if (bare !== null) issue = Number(bare[1]);
  }
  if (issue === null) {
    // issue=66, issue:66, issue #66, issue-42 (run-name work / agent).
    const kvIssue = /\bissue\s*[-:=#_]\s*(\d+)\b/i.exec(title);
    if (kvIssue !== null) issue = Number(kvIssue[1]);
  }
  if (target === null) {
    const kvTarget = /\btarget\s*[:=]\s*([a-z0-9][a-z0-9_-]*)/i.exec(title);
    if (kvTarget !== null) target = kvTarget[1]!.toLowerCase();
  }
  if (target === null) {
    // run-name work / agent: «agent <target> issue-<N>».
    const agentName = /^agent\s+([a-z0-9][a-z0-9_-]*)\s+/i.exec(title);
    if (agentName !== null) target = agentName[1]!.toLowerCase();
  }
  if (issue !== null && !Number.isInteger(issue)) issue = null;
  return { target, issue };
}

/** Терпеливый маппер одного run из GET /actions/runs; null — malformed запись. */
export function mapWorkflowRun(payload: unknown, repo: string): RunRecord | null {
  if (!isRecord(payload)) return null;
  const id = payload.id;
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const status = typeof payload.status === 'string' ? payload.status.trim() : '';
  const createdAt = typeof payload.created_at === 'string' ? payload.created_at : '';
  if (
    typeof id !== 'number' ||
    !Number.isInteger(id) ||
    id <= 0 ||
    name === '' ||
    status === '' ||
    !isValidDate(createdAt)
  ) {
    return null;
  }
  const htmlUrl =
    typeof payload.html_url === 'string' && payload.html_url !== ''
      ? payload.html_url
      : `https://github.com/${repo}/actions/runs/${id}`;
  const conclusion =
    typeof payload.conclusion === 'string' && payload.conclusion !== '' ? payload.conclusion : null;
  const displayTitle = typeof payload.display_title === 'string' ? payload.display_title.trim() : '';
  const { target, issue } = parseRunTargetIssue(displayTitle);
  return {
    id,
    runNumber: typeof payload.run_number === 'number' && payload.run_number > 0 ? payload.run_number : 0,
    workflowName: name,
    repo,
    status,
    conclusion,
    displayTitle: displayTitle !== '' ? displayTitle : name,
    target,
    issue,
    htmlUrl,
    createdAt,
    event: typeof payload.event === 'string' ? payload.event.trim() : '',
  };
}

export function isActiveRun(status: string): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
}

/** Workflow в состоянии active можно запускать вручную; disabled — только история. */
export function isWorkflowDispatchable(workflow: Pick<ResolvedWorkflow, 'state'>): boolean {
  return workflow.state === 'active';
}

/** Держит выбор workflow валидным: если текущий пропал, берём первый доступный. */
export function nextSelectedKey(
  available: readonly DispatchableWorkflowKey[],
  current: DispatchableWorkflowKey,
): DispatchableWorkflowKey | null {
  if (available.length === 0) return null;
  if (available.includes(current)) return current;
  return available[0]!;
}

/**
 * Строгие известные форматы run-name, для которых Retry безопасен: они
 * однозначно содержат target и номер задачи. «Любой #N» сюда не попадает.
 */
const RETRYABLE_RUN_NAME_PATTERNS: readonly RegExp[] = [
  // work / agent: run-name: agent ${{ inputs.target }} issue-${{ inputs.issue }}
  /^agent\s+([a-z0-9][a-z0-9_-]*)\s+issue-(\d+)$/i,
];

export interface RetryTarget {
  target: string | null;
  issue: number;
}

/** Разбирает строгий известный run-name; null — формат не гарантирует issue. */
export function parseRetryableRunName(displayTitle: string): RetryTarget | null {
  const title = displayTitle.trim();
  for (const pattern of RETRYABLE_RUN_NAME_PATTERNS) {
    const match = pattern.exec(title);
    if (match === null) continue;
    const issue = Number(match[2]);
    if (!Number.isInteger(issue) || issue <= 0) continue;
    return { target: match[1]!.toLowerCase(), issue };
  }
  return null;
}

/**
 * Retry предлагается только для ручных workflow_dispatch-прогонов с известным
 * строгим run-name: иначе `/harness retry` может уйти не в ту задачу.
 */
export function canRetryRun(run: Pick<RunRecord, 'event' | 'displayTitle'>): boolean {
  return run.event === 'workflow_dispatch' && parseRetryableRunName(run.displayTitle) !== null;
}

/** Маппер GET /actions/workflows; бросает ошибку на malformed верхнем уровне. */
export function mapWorkflowList(payload: unknown): WorkflowListItem[] {
  if (!isRecord(payload) || !Array.isArray(payload.workflows)) {
    throw new Error('GitHub workflows response must contain workflows array');
  }
  const items: WorkflowListItem[] = [];
  for (const entry of payload.workflows) {
    if (!isRecord(entry)) continue;
    const id = entry.id;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || name === '') continue;
    items.push({
      id,
      name,
      path: typeof entry.path === 'string' ? entry.path : '',
      state: typeof entry.state === 'string' ? entry.state : '',
    });
  }
  return items;
}

/**
 * Достаёт inputs workflow_dispatch из исходника workflow-файла.
 * Возвращает null, если workflow_dispatch не объявлен (запуск невозможен),
 * и [], если он объявлен без inputs. Вложенные flow-style значения не
 * поддерживаются так же, как в parseTargetManifest.
 */
export function parseWorkflowInputs(source: string): WorkflowInput[] | null {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);

  // Блок ищем только внутри on.workflow_dispatch, а не workflow_call.inputs.
  let dispatchIndex = -1;
  let dispatchIndent = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)workflow_dispatch:\s*(.*)$/.exec(stripYamlComment(lines[index]!));
    if (match === null) continue;
    dispatchIndex = index;
    dispatchIndent = match[1]!.length;
    const inline = match[2]!.trim();
    if (inline !== '' && inline !== '{}' && inline !== 'null') return [];
    break;
  }
  if (dispatchIndex < 0) return null;

  let inputsIndent = -1;
  let inputsIndex = -1;
  for (let index = dispatchIndex + 1; index < lines.length; index += 1) {
    const line = stripYamlComment(lines[index]!);
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= dispatchIndent) break;
    const match = /^(\s*)inputs:\s*(.*)$/.exec(line);
    if (match === null) continue;
    if (match[2]!.trim() !== '') return [];
    inputsIndent = indent;
    inputsIndex = index;
    break;
  }
  if (inputsIndent < 0 || inputsIndex < 0) return [];

  const inputs: WorkflowInput[] = [];
  let entryIndent = -1;
  let current: WorkflowInput | null = null;
  let optionsIndent = -1;
  for (let index = inputsIndex + 1; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const line = stripYamlComment(rawLine).trimEnd();
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= inputsIndent) break;

    // Элемент YAML-списка options: «- quick» глубже строки options:.
    const listItem = /^(\s*)-\s*(.*)$/.exec(line);
    if (optionsIndent >= 0 && listItem !== null && indent >= optionsIndent && current !== null) {
      const option = unquote(listItem[2]!.trim());
      if (option !== '') current.options = [...(current.options ?? []), option];
      continue;
    }
    optionsIndent = -1;

    const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim());
    if (match === null) continue;
    if (entryIndent < 0) entryIndent = indent;
    if (indent === entryIndent) {
      const inline = match[2]!.trim();
      if (inline !== '' && inline !== '{}' && inline !== 'null') {
        // Новая запись с inline-описанием: её вложенные строки не должны
        // приписаться предыдущему input.
        current = null;
        continue;
      }
      current = { name: match[1]!, required: false, defaultValue: null, type: 'string' };
      inputs.push(current);
      continue;
    }
    if (current === null) continue;
    const key = match[1]!;
    const value = unquote(match[2]!.trim());
    if (key === 'required') current.required = value === 'true';
    else if (key === 'default') current.defaultValue = value === '' ? null : value;
    else if (key === 'type' && value !== '') current.type = value;
    else if (key === 'options') {
      if (value === '') optionsIndent = indent;
      else if (value.startsWith('[') && value.endsWith(']')) {
        current.options = value
          .slice(1, -1)
          .split(',')
          .map((item) => unquote(item.trim()))
          .filter((item) => item !== '');
      }
    }
  }
  return inputs;
}

/**
 * Эффективные значения формы: введённое оператором, иначе default из схемы.
 * UI и payload обязаны видеть одно и то же значение (иначе required input с
 * default выглядит заполненным, но не уходит в dispatch).
 */
export function effectiveInputValues(
  schema: readonly WorkflowInput[],
  values: Record<string, string>,
): Record<string, string> {
  const effective: Record<string, string> = {};
  for (const field of schema) {
    const value = (values[field.name] ?? field.defaultValue ?? '').trim();
    if (value !== '') effective[field.name] = value;
  }
  return effective;
}

/** Строит inputs для workflow_dispatch по live/fallback-схеме. */
export function buildDispatchPayload(
  schema: readonly WorkflowInput[],
  values: Record<string, string>,
): DispatchPayloadResult {
  const errors: string[] = [];
  const inputs: Record<string, string> = {};
  for (const field of schema) {
    const raw = (values[field.name] ?? field.defaultValue ?? '').trim();
    if (raw === '') {
      if (field.required) errors.push(`Заполните «${field.name}».`);
      continue;
    }
    const normalized = normalizeInputValue(field, raw);
    if ('error' in normalized) {
      errors.push(normalized.error);
      continue;
    }
    inputs[field.name] = normalized.value;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, inputs };
}

function normalizeInputValue(field: WorkflowInput, value: string): { value: string } | { error: string } {
  const type = field.type.toLowerCase();
  if (type === 'boolean') {
    if (/^true$/i.test(value)) return { value: 'true' };
    if (/^false$/i.test(value)) return { value: 'false' };
    return { error: `«${field.name}»: boolean input принимает только true или false.` };
  }
  if (type === 'choice') {
    const options = field.options ?? [];
    if (options.length > 0 && !options.includes(value)) {
      return { error: `«${field.name}»: допустимые значения — ${options.join(', ')}.` };
    }
    return { value };
  }
  if (type === 'number') {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return { error: `«${field.name}» должен быть числом.` };
    return { value };
  }
  const nameProblem = validateInputName(field.name, value);
  return nameProblem === null ? { value } : { error: nameProblem };
}

function validateInputName(name: string, value: string): string | null {
  const normalized = name.toLowerCase();
  if (/^(issue|run_id|runid|pr|pr_number|issue_number|run_number)$/.test(normalized) || /_id$/.test(normalized)) {
    if (!/^\d+$/.test(value)) return `«${name}» должен быть целым числом без пробелов.`;
  }
  if (normalized === 'target' && !/^[a-z0-9][a-z0-9_-]*$/i.test(value)) {
    return '«target» должен быть alias: только латиница, цифры, дефис и подчёркивание.';
  }
  if (value.length > 200) return `«${name}»: значение длиннее 200 символов.`;
  return null;
}

/**
 * Предупреждение для формы запуска: fallback-схема может быть неполной и не
 * совпадать с живым workflow. null — схема прочитана из live-файла.
 */
export function fallbackSchemaWarning(
  key: DispatchableWorkflowKey,
  source: InputsSchemaResult['source'],
): string | null {
  if (source !== 'fallback') return null;
  return `Схема inputs «${WORKFLOW_NAMES[key]}» собрана по fallback: live-файл workflow недоступен. Сверьте поля с workflow и подтвердите запуск вручную.`;
}

/** Запуск по fallback-схеме требует явного подтверждения оператора. */
export function dispatchNeedsFallbackConfirmation(source: InputsSchemaResult['source']): boolean {
  return source === 'fallback';
}

/** Тело audit-комментария для issue #15: actor/action/run/issue/время/ссылка. */
export function buildAuditComment(entry: AuditEntry): string {
  const parts = [
    `actor=@${sanitizeAuditValue(entry.actor)}`,
    `action=${sanitizeAuditValue(entry.action)}`,
    `workflow=${sanitizeAuditValue(entry.workflow)}`,
  ];
  if (entry.repo) parts.push(`repo=${sanitizeAuditValue(entry.repo)}`);
  if (entry.runId != null) parts.push(`run=${entry.runId}`);
  if (entry.issue != null) parts.push(`issue=${entry.issue}`);
  if (entry.target) parts.push(`target=${sanitizeAuditValue(entry.target)}`);
  parts.push(`time=${entry.at}`);
  if (entry.link) parts.push(`link=${sanitizeAuditValue(entry.link)}`);
  return `${AUDIT_COMMENT_MARKER} ${parts.join(', ')}`;
}

/**
 * Audit не должен содержать секреты: значения вычищаются от строк, похожих
 * на токены (ghp_/github_pat_/Bearer …), и от переводов строк.
 */
export function sanitizeAuditValue(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/«redacted:[^»]*»/g, '[redacted]')
    .replace(/(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g, '[redacted]')
    .replace(/bearer\s+[A-Za-z0-9._-]{10,}/gi, 'bearer [redacted]')
    .replace(/bearer\s+\[redacted\]/gi, 'bearer [redacted]')
    .trim();
}

// ---------------------------------------------------------------------------
// GitHub API (только существующие workflows и комментарии; токен в header)
// ---------------------------------------------------------------------------

/**
 * Каталог harness-workflow: репозитории берём из target-манифестов
 * (aliases core/work), затем ищем точные имена workflow в /actions/workflows.
 * Ошибки и ненайденные имена не роняют раздел, а попадают в notes.
 */
export async function loadWorkflowCatalog(
  accessToken: string,
  options: RunsRequestOptions = {},
): Promise<ResolvedCatalog> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const notes: string[] = [];
  const errors: string[] = [];

  const candidateRepos: string[] = [];
  const pushRepo = (repo: string | null): void => {
    if (repo !== null && !candidateRepos.includes(repo)) candidateRepos.push(repo);
  };
  for (const alias of WORKFLOW_SOURCE_ALIASES) {
    const lookup = await loadTargetRepo(alias, accessToken, fetchImpl, options.signal);
    if ('error' in lookup) {
      // Недоступный манифест нельзя показывать как «просто меньше workflow»:
      // это явная ошибка каталога (например, targets/work.yml ещё нет в main).
      errors.push(
        `target-манифест «${alias}» (targets/${alias}.yml) недоступен в ${CORE_REPO}: ${lookup.error} Workflow этого репозитория не показаны.`,
      );
      if (alias === 'core') pushRepo(CORE_REPO);
      continue;
    }
    pushRepo(lookup.repo);
    if (alias === 'core' && lookup.repo !== CORE_REPO) pushRepo(CORE_REPO);
  }
  if (candidateRepos.length === 0) {
    return {
      workflows: [],
      notes,
      errors: [...errors, 'Не найдено ни одного репозитория для поиска workflow.'],
    };
  }

  const workflows: ResolvedWorkflow[] = [];
  const unresolved = new Map<WorkflowKey, string>(
    (Object.keys(WORKFLOW_NAMES) as WorkflowKey[]).map((key) => [key, WORKFLOW_NAMES[key]]),
  );
  for (const repo of candidateRepos) {
    if (unresolved.size === 0) break;
    let items: WorkflowListItem[];
    try {
      const payload = await requestJson(
        `${GITHUB_API_URL}/repos/${repo}/actions/workflows?per_page=${WORKFLOWS_PAGE_SIZE}`,
        accessToken,
        fetchImpl,
        options.signal,
      );
      items = mapWorkflowList(payload);
    } catch (cause) {
      if (isAbort(cause)) throw cause;
      notes.push(`Список workflows в ${repo} недоступен: ${asMessage(cause)}`);
      continue;
    }
    for (const item of items) {
      if (item.state === 'deleted_manually_without_disabled') continue;
      for (const [key, name] of [...unresolved]) {
        if (item.name !== name) continue;
        unresolved.delete(key);
        if (item.state !== 'active') {
          notes.push(
            `Workflow «${name}» (${repo}) в состоянии «${item.state || 'unknown'}»: ручной запуск недоступен, история остаётся.`,
          );
        }
        workflows.push({
          key,
          name,
          repo,
          workflowId: item.id,
          path: item.path,
          state: item.state,
        });
      }
    }
  }
  for (const name of unresolved.values()) {
    notes.push(`Workflow «${name}» не найден: история/запуск для него недоступны.`);
  }
  workflows.sort((left, right) => left.name.localeCompare(right.name));
  return { workflows, notes, errors };
}

type TargetRepoLookup = { repo: string } | { error: string };

async function loadTargetRepo(
  alias: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<TargetRepoLookup> {
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/targets/${alias}.yml`,
      accessToken,
      'application/vnd.github.raw+json',
      'GET',
      fetchImpl,
      signal,
    );
    const source = await response.text();
    const manifest = parseTargetManifest(source, alias);
    return { repo: manifest.repo };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return { error: asMessage(cause) };
  }
}

/** Права оператора и default branch из GET /repos/{repo} текущей сессией. */
export async function loadOperatorStatus(
  accessToken: string,
  options: RunsRequestOptions = {},
): Promise<OperatorStatus> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const payload = await requestJson(
      `${GITHUB_API_URL}/repos/${CORE_REPO}`,
      accessToken,
      fetchImpl,
      options.signal,
    );
    if (!isRecord(payload)) {
      return { isOperator: false, defaultBranch: 'main', note: 'GitHub вернул неожиданный payload репозитория.' };
    }
    const defaultBranch = typeof payload.default_branch === 'string' && payload.default_branch !== ''
      ? payload.default_branch
      : 'main';
    const permissions = isRecord(payload.permissions) ? payload.permissions : {};
    const isOperator = permissions.push === true || permissions.admin === true;
    const note = isOperator
      ? null
      : 'Действия доступны только оператору с push-доступом к harness-core; история остаётся видимой.';
    return { isOperator, defaultBranch, note };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return {
      isOperator: false,
      defaultBranch: 'main',
      note: `Права не удалось проверить (${asMessage(cause)}): действия запусков скрыты, история может быть видимой.`,
    };
  }
}

/**
 * История прогонов: отдельный запрос /actions/workflows/{id}/runs на каждый
 * resolved workflow. Общая страница /actions/runs (50 записей) теряла прогоны
 * занятого workflow, если другие workflow были новее. Ошибки per-workflow
 * изолированы, дубликаты прогонов схлопываются.
 */
export async function loadRunsHistory(
  accessToken: string,
  workflows: readonly ResolvedWorkflow[],
  options: RunsRequestOptions = {},
): Promise<RunHistoryResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (workflows.length === 0) return { runs: [], errors: [] };

  const results = await Promise.all(
    workflows.map(async (workflow): Promise<{ runs: RunRecord[]; error: string | null }> => {
      try {
        const payload = await requestJson(
          `${GITHUB_API_URL}/repos/${workflow.repo}/actions/workflows/${workflow.workflowId}/runs?per_page=${RUNS_HISTORY_LIMIT}`,
          accessToken,
          fetchImpl,
          options.signal,
        );
        if (!isRecord(payload) || !Array.isArray(payload.workflow_runs)) {
          throw new Error('GitHub runs response must contain workflow_runs array');
        }
        const mapped: RunRecord[] = [];
        for (const item of payload.workflow_runs) {
          const run = mapWorkflowRun(item, workflow.repo);
          if (run !== null) mapped.push(run);
        }
        return { runs: mapped, error: null };
      } catch (cause) {
        if (isAbort(cause)) throw cause;
        return {
          runs: [],
          error: `История прогонов «${workflow.name}» (${workflow.repo}) недоступна: ${asMessage(cause)}`,
        };
      }
    }),
  );

  const errors = [...new Set(results.flatMap((result) => (result.error === null ? [] : [result.error])))];
  const seen = new Set<string>();
  const merged = results
    .flatMap((result) => result.runs)
    .filter((run) => {
      const key = `${run.repo}:${run.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (left, right) =>
        Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id - left.id,
    )
    .slice(0, RUNS_HISTORY_LIMIT);
  return { runs: merged, errors };
}

/**
 * Inputs для формы запуска: читаем live-файл workflow по path и парсим
 * workflow_dispatch.inputs. Ошибка → fallback-схема с note, а не падение.
 */
export async function loadWorkflowInputsSchema(
  accessToken: string,
  workflow: ResolvedWorkflow,
  options: RunsRequestOptions = {},
): Promise<InputsSchemaResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (workflow.path === '') {
    return { schema: FALLBACK_INPUT_SCHEMAS[workflow.key], source: 'fallback', note: 'Путь workflow-файла неизвестен: форма собрана по базовым inputs.' };
  }
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${workflow.repo}/contents/${workflow.path}`,
      accessToken,
      'application/vnd.github.raw+json',
      'GET',
      fetchImpl,
      options.signal,
    );
    const source = await response.text();
    const parsed = parseWorkflowInputs(source);
    if (parsed === null) {
      return {
        schema: FALLBACK_INPUT_SCHEMAS[workflow.key],
        source: 'fallback',
        note: `Workflow «${workflow.name}» не объявляет workflow_dispatch: ручной запуск GitHub отклонит; форма показана по базовым inputs.`,
      };
    }
    return { schema: parsed, source: 'workflow', note: null };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return {
      schema: FALLBACK_INPUT_SCHEMAS[workflow.key],
      source: 'fallback',
      note: `Inputs «${workflow.name}» не удалось прочитать (${asMessage(cause)}): форма собрана по базовым inputs.`,
    };
  }
}

/** Ручной запуск существующего workflow через workflow_dispatch. */
export async function dispatchWorkflow(
  accessToken: string,
  workflow: ResolvedWorkflow,
  ref: string,
  inputs: Record<string, string>,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (ref.trim() === '') {
    return { ok: false, kind: 'validation', message: 'Не определён ref (default branch) для запуска.' };
  }
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${workflow.repo}/actions/workflows/${workflow.workflowId}/dispatches`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      options.signal,
      JSON.stringify({ ref: ref.trim(), inputs }),
    );
    if (response.status === 204) {
      const runsUrl = workflow.path === ''
        ? `https://github.com/${workflow.repo}/actions`
        : `https://github.com/${workflow.repo}/actions/workflows/${workflow.path.split('/').pop()}`;
      return { ok: true, link: runsUrl, detail: `Запуск отправлен: ${workflow.name} @ ${ref.trim()}.` };
    }
    const text = await safeText(response);
    if (!response.ok) return githubActionFailure(response.status, text);
    return {
      ok: false,
      kind: 'response',
      message: `GitHub ответил ${response.status} без подтверждения запуска; проверьте список прогонов перед повтором.`,
    };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return { ok: false, kind: 'network', message: networkMessage('запуска workflow') };
  }
}

/** Отмена активного run (queued/in_progress); 409 и ошибки прав видны явно. */
export async function cancelWorkflowRun(
  accessToken: string,
  run: RunRecord,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${run.repo}/actions/runs/${run.id}/cancel`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      options.signal,
    );
    if (response.status === 202 || response.status === 200) {
      return { ok: true, link: run.htmlUrl, detail: `Отмена запрошена для run ${run.id}.` };
    }
    const text = await safeText(response);
    if (!response.ok) return githubActionFailure(response.status, text);
    return {
      ok: false,
      kind: 'response',
      message: `GitHub ответил ${response.status} на cancel; проверьте статус прогона в списке.`,
    };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return { ok: false, kind: 'network', message: networkMessage('отмены прогона') };
  }
}

/**
 * Комментарий к задаче harness-core: retry («/harness retry») или audit
 * (issue #15). Возвращает ссылку на созданный комментарий.
 */
export async function postIssueComment(
  accessToken: string,
  issueNumber: number,
  body: string,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { ok: false, kind: 'validation', message: 'Номер задачи должен быть положительным целым числом.' };
  }
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}/comments`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      options.signal,
      JSON.stringify({ body }),
    );
    const text = await safeText(response);
    if (!response.ok) return githubActionFailure(response.status, text);
    const payload = parseJson(text);
    if (isRecord(payload) && typeof payload.html_url === 'string' && payload.html_url !== '') {
      return { ok: true, link: payload.html_url, detail: `Комментарий к #${issueNumber} создан.` };
    }
    return {
      ok: false,
      kind: 'response',
      message: `GitHub не подтвердил комментарий к #${issueNumber}: в ответе нет ссылки. Проверьте issue перед повтором.`,
    };
  } catch (cause) {
    if (isAbort(cause)) throw cause;
    return { ok: false, kind: 'network', message: networkMessage(`комментария к #${issueNumber}`) };
  }
}

/** Audit-запись о действии в issue #15; возвращает ссылку на комментарий. */
export async function writeAuditEntry(
  accessToken: string,
  entry: AuditEntry,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  return postIssueComment(accessToken, AUDIT_ISSUE_NUMBER, buildAuditComment(entry), options);
}

// ---------------------------------------------------------------------------
// Внутренние помощники
// ---------------------------------------------------------------------------

function githubActionFailure(status: number, responseText: string): WorkflowActionResult {
  const detail = githubErrorDetail(responseText);
  if (status === 401) {
    return { ok: false, kind: 'github', status, message: 'GitHub не принял OAuth-сессию (401). Выйдите и войдите снова.' };
  }
  if (status === 403) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `Нет прав на действие (403): нужен push-доступ оператора к harness-core (Actions: write).${detail !== '' ? ` GitHub: ${detail}` : ''}`,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `Workflow или прогон не найден (404): проверьте, что workflow существует и доступен.${detail !== '' ? ` GitHub: ${detail}` : ''}`,
    };
  }
  if (status === 409) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `Прогон нельзя отменить (409): он уже завершён или отменяется.${detail !== '' ? ` GitHub: ${detail}` : ''}`,
    };
  }
  if (status === 422) {
    return {
      ok: false,
      kind: 'github',
      status,
      message: `GitHub отклонил запрос (422): проверьте inputs запуска.${detail !== '' ? ` GitHub: ${detail}` : ''}`,
    };
  }
  return { ok: false, kind: 'github', status, message: `GitHub API вернул ошибку ${status}.${detail !== '' ? ` ${detail}` : ''}` };
}

function githubErrorDetail(responseText: string): string {
  const payload = parseJson(responseText);
  if (!isRecord(payload)) return responseText.trim();
  const parts: string[] = [];
  if (typeof payload.message === 'string' && payload.message !== '') parts.push(payload.message);
  if (payload.errors !== undefined) parts.push(JSON.stringify(payload.errors));
  return parts.join(' — ');
}

async function requestJson(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const response = await request(
    url,
    accessToken,
    'application/vnd.github+json',
    'GET',
    fetchImpl,
    signal,
  );
  const text = await safeText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('GitHub вернул некорректный JSON.');
  }
}

async function request(
  url: string,
  accessToken: string,
  accept: string,
  method: 'GET' | 'POST',
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  body?: string,
): Promise<Response> {
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' && body !== undefined ? { body } : {}),
      signal,
    });
  } catch (cause) {
    if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
    throw new Error('GitHub API недоступен. Проверьте соединение и попробуйте ещё раз.');
  }
  if (!response.ok && method === 'GET') {
    // GET-ошибки читаются вызывающим кодом через asMessage; сохраняем статус.
    throw new Error(getStatusMessage(response.status));
  }
  return response;
}

export function getStatusMessage(status: number): string {
  if (status === 401) return 'GitHub не принял OAuth-сессию (401). Выйдите и войдите снова; сессия не удалена автоматически.';
  if (status === 403) return 'GitHub ограничил доступ (403): проверьте права репозитория или лимит API.';
  if (status === 404) return 'Данные недоступны этому пользователю или не найдены (404).';
  return `GitHub API вернул ошибку ${status}.`;
}

function networkMessage(action: string): string {
  return `GitHub API недоступен во время ${action}. Проверьте соединение и попробуйте ещё раз.`;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function parseJson(source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    return null;
  }
}

function stripYamlComment(line: string): string {
  let quote: 'single' | 'double' | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (char === "'" && quote !== 'double') {
      quote = quote === 'single' ? null : 'single';
    } else if (char === '"' && quote !== 'single') {
      quote = quote === 'double' ? null : 'double';
    } else if (char === '#' && quote === null && (index === 0 || /\s/.test(line[index - 1]!))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // нет-нет, вернём как есть — это только default для формы запуска
    }
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDate(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function isAbort(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

function asMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
