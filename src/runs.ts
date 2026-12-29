/**
 * Раздел «Прогоны»: история и ручные действия над harness-workflow.
 *
 * Здесь нет бизнес-логики dispatch/publish: консоль только вызывает
 * существующие GitHub Actions workflows (workflow_dispatch/cancel) и пишет
 * комментарии (`/harness retry` к задаче, audit-запись в issue #15).
 * Токен OAuth-сессии уходит только в Authorization header. Чтения
 * допускают токен `null` (гость): запросы идут без Authorization к
 * публичным данным; мутирующие функции требуют строку и в гостевой режим
 * не вызываются (гейт в UI + типы).
 */

import { parseTargetManifest } from './dashboard';
import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { CORE_REPO, KEY_AUDIT_ISSUE_NUMBER } from './config';
import { requireCapability } from './access';
import type { AccessPolicy } from './access';

const GITHUB_API_URL = 'https://api.github.com';

/** Репозиторий задач harness: issues, retry-комментарии и audit-дневник. */
export { CORE_REPO };

/** Audit-дневник harness (issue, в который консоль пишет каждое действие). */
export const AUDIT_ISSUE_NUMBER = KEY_AUDIT_ISSUE_NUMBER;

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

const RUNS_PAGE_SIZE = 50;
const WORKFLOWS_PAGE_SIZE = 100;

export interface WorkflowInput {
  name: string;
  required: boolean;
  defaultValue: string | null;
  type: string;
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
}

export interface OperatorStatus {
  /** true, если push/admin есть хотя бы в одном репозитории workflow. */
  isOperator: boolean;
  defaultBranch: string;
  note: string | null;
  /** Права по каждому репозиторию раздельно: core и work не смешиваются. */
  repos: RepoPermission[];
}

/** Права текущей сессии в одном репозитории, подтверждённые ответом GitHub. */
export interface RepoPermission {
  repo: string;
  push: boolean;
  admin: boolean;
  defaultBranch: string;
}

/** Право запускать workflow в конкретном репозитории: push или admin именно там. */
export function canOperateRepo(
  operator: OperatorStatus | null,
  repo: string,
): boolean {
  if (operator === null || typeof operator !== 'object') return false;
  if (typeof repo !== 'string' || repo === '') return false;
  if (!Array.isArray(operator.repos)) return false;
  // Только строгий boolean из ответа GitHub: truthy-мусор не даёт права.
  return operator.repos.some(
    (item) => item?.repo === repo && (item?.push === true || item?.admin === true),
  );
}

export type RunMutationGate = { ok: true } | { ok: false; message: string };

/**
 * Единый гейт мутирующих действий «Прогонов» (dispatch/cancel/retry): сначала
 * per-repo право push/admin (как и раньше), затем capability writeRuns.
 *
 * Per-repo отказ возвращается значением — UI показывает его в actionError.
 * Отсутствие capability бросает AccessDeniedError: гостю закрыт и программный
 * путь, а не только скрытая кнопка. Для authenticated обе capability есть,
 * поэтому второй гейт там всегда проходит.
 */
export function gateRunMutation(
  access: AccessPolicy,
  operator: OperatorStatus | null,
  repo: string,
  deniedMessage: string,
): RunMutationGate {
  if (!canOperateRepo(operator, repo)) return { ok: false, message: deniedMessage };
  requireCapability(access, 'writeRuns');
  return { ok: true };
}

/** Default branch конкретного репо из прав оператора; fallback — main. */
export function defaultBranchForRepo(operator: OperatorStatus | null, repo: string): string {
  if (operator === null || typeof operator !== 'object' || !Array.isArray(operator.repos)) {
    return 'main';
  }
  const branch = operator.repos.find((item) => item?.repo === repo)?.defaultBranch;
  return typeof branch === 'string' && branch !== '' ? branch : 'main';
}

/** Репозитории, где живут workflow: core всегда, work/publish-репо из резолва. */
export function operatorRepos(workflows: readonly ResolvedWorkflow[]): string[] {
  const repos = new Set<string>([CORE_REPO]);
  for (const workflow of workflows) {
    if (workflow.repo !== '') repos.add(workflow.repo);
  }
  return [...repos];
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
      /** id run, если GitHub вернул его в ответе dispatch (поле workflow_run_id). */
      runId?: number | null;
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
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
}

const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

/** Fallback-схемы inputs, если live-файл workflow недоступен или не распарсен. */
export const FALLBACK_INPUT_SCHEMAS: Record<WorkflowKey, WorkflowInput[]> = {
  dispatch: [
    { name: 'target', required: true, defaultValue: null, type: 'string' },
    { name: 'issue', required: true, defaultValue: null, type: 'string' },
  ],
  publish: [
    { name: 'target', required: true, defaultValue: null, type: 'string' },
    { name: 'issue', required: true, defaultValue: null, type: 'string' },
    { name: 'run_id', required: false, defaultValue: null, type: 'string' },
  ],
  agent: [],
  testUser: [
    { name: 'target', required: true, defaultValue: null, type: 'string' },
    { name: 'issue', required: true, defaultValue: null, type: 'string' },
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
    const kvIssue = /\bissue\s*[:=#]\s*(\d+)\b/i.exec(title);
    if (kvIssue !== null) issue = Number(kvIssue[1]);
  }
  if (target === null) {
    const kvTarget = /\btarget\s*[:=]\s*([a-z0-9][a-z0-9_-]*)/i.exec(title);
    if (kvTarget !== null) target = kvTarget[1]!.toLowerCase();
  }
  if (issue !== null && !Number.isInteger(issue)) issue = null;
  return { target, issue };
}

/**
 * Достаёт номер задачи из head-ветки прогона: харнес создаёт ветки вида
 * «harness/issue-<N>-…». Это fallback, когда display_title не содержит
 * номера (dispatch/publish называют прогон без «#N»).
 */
export function parseRunIssueFromBranch(branch: string): number | null {
  const match = /(?:^|[/_.\s])issue[-_/]?(\d+)(?=$|[-_/.\s])/i.exec(branch.trim());
  if (match === null) return null;
  const issue = Number(match[1]);
  return Number.isInteger(issue) && issue > 0 ? issue : null;
}

/** Номер задачи из метаданных run: head_branch, затем pull_requests[].head.ref. */
function parseRunIssueFromMetadata(payload: Record<string, unknown>): number | null {
  if (typeof payload.head_branch === 'string') {
    const fromBranch = parseRunIssueFromBranch(payload.head_branch);
    if (fromBranch !== null) return fromBranch;
  }
  if (Array.isArray(payload.pull_requests)) {
    for (const entry of payload.pull_requests) {
      if (!isRecord(entry) || !isRecord(entry.head)) continue;
      const ref = entry.head.ref;
      if (typeof ref !== 'string') continue;
      const fromRef = parseRunIssueFromBranch(ref);
      if (fromRef !== null) return fromRef;
    }
  }
  return null;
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
  const htmlUrl = isRunUrl(
    typeof payload.html_url === 'string' ? payload.html_url.trim() : '',
    'html',
    repo,
  )
    ? (payload.html_url as string).trim()
    : `https://github.com/${repo}/actions/runs/${id}`;
  const conclusion =
    typeof payload.conclusion === 'string' && payload.conclusion !== '' ? payload.conclusion : null;
  const displayTitle = typeof payload.display_title === 'string' ? payload.display_title.trim() : '';
  const fromTitle = parseRunTargetIssue(displayTitle);
  // Приоритет у display_title; branch/PR-метаданные — только fallback.
  const issue = fromTitle.issue ?? parseRunIssueFromMetadata(payload);
  return {
    id,
    runNumber: typeof payload.run_number === 'number' && payload.run_number > 0 ? payload.run_number : 0,
    workflowName: name,
    repo,
    status,
    conclusion,
    displayTitle: displayTitle !== '' ? displayTitle : name,
    target: fromTitle.target,
    issue,
    htmlUrl,
    createdAt,
    event: typeof payload.event === 'string' ? payload.event.trim() : '',
  };
}

export function isActiveRun(status: string): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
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
  for (let index = inputsIndex + 1; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const line = stripYamlComment(rawLine).trimEnd();
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= inputsIndent) break;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim());
    if (match === null) continue;
    if (entryIndent < 0) entryIndent = indent;
    if (indent === entryIndent) {
      const inline = match[2]!.trim();
      if (inline !== '' && inline !== '{}' && inline !== 'null') continue;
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
  }
  return inputs;
}

/** Строит inputs для workflow_dispatch по live/fallback-схеме. */
export function buildDispatchPayload(
  schema: readonly WorkflowInput[],
  values: Record<string, string>,
): DispatchPayloadResult {
  const errors: string[] = [];
  const inputs: Record<string, string> = {};
  for (const field of schema) {
    const raw = (values[field.name] ?? '').trim();
    if (raw === '') {
      if (field.required) errors.push(`Заполните «${field.name}».`);
      continue;
    }
    const problem = validateInputValue(field.name, raw);
    if (problem !== null) {
      errors.push(problem);
      continue;
    }
    inputs[field.name] = raw;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, inputs };
}

function validateInputValue(name: string, value: string): string | null {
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
  accessToken: string | null,
  options: RunsRequestOptions = {},
): Promise<ResolvedCatalog> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const notes: string[] = [];

  const candidateRepos: string[] = [];
  const pushRepo = (repo: string | null): void => {
    if (repo !== null && !candidateRepos.includes(repo)) candidateRepos.push(repo);
  };
  for (const alias of WORKFLOW_SOURCE_ALIASES) {
    const repo = await loadTargetRepo(alias, accessToken, fetchImpl, options.signal, timeoutMs);
    if (repo === null) {
      notes.push(`target-манифест «${alias}» недоступен: репозиторий workflow берём из остальных кандидатов.`);
      if (alias === 'core') pushRepo(CORE_REPO);
      continue;
    }
    pushRepo(repo);
    if (alias === 'core' && repo !== CORE_REPO) pushRepo(CORE_REPO);
  }
  if (candidateRepos.length === 0) {
    return { workflows: [], notes: [...notes, 'Не найдено ни одного репозитория для поиска workflow.'] };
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
        timeoutMs,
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
  return { workflows, notes };
}

async function loadTargetRepo(
  alias: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string | null> {
  const combined = fetchSignal(signal, timeoutMs);
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/contents/targets/${alias}.yml`,
      accessToken,
      'application/vnd.github.raw+json',
      'GET',
      fetchImpl,
      combined.signal,
      timeoutMs,
    );
    // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
    // Часть fetch-реализаций отклоняет чтение тела DOMException('AbortError')
    // и на таймаут-сигнале — это таймаут (note + fallback), а не отмена
    // вызывающей стороны, которую нужно пробрасывать.
    const source = await response.text();
    const manifest = parseTargetManifest(source, alias);
    return manifest.repo;
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (isAbort(cause) && !isTimeoutAbort(combined.signal)) throw cause;
    return null;
  } finally {
    combined.cleanup();
  }
}

/**
 * Права оператора по каждому репозиторию раздельно (core/work: push/admin)
 * и default branch core-репозитория. Ошибка одного репозитория не скрывает
 * права остальных: они остаются в `repos`, причина уходит в `note`.
 */
export async function loadOperatorStatus(
  accessToken: string | null,
  repos: readonly string[],
  options: RunsRequestOptions = {},
): Promise<OperatorStatus> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const unique = [...new Set(repos.filter((repo) => repo !== ''))];

  const settled = await Promise.all(
    unique.map(async (repo) => {
      try {
        const payload = await requestJson(
          `${GITHUB_API_URL}/repos/${repo}`,
          accessToken,
          fetchImpl,
          options.signal,
          timeoutMs,
        );
        if (!isRecord(payload)) {
          return {
            permission: null,
            error: `${repo}: GitHub вернул неожиданный payload репозитория.`,
          };
        }
        return { permission: parseRepoPermission(repo, payload), error: null as string | null };
      } catch (cause) {
        if (isAbort(cause)) throw cause;
        return { permission: null, error: `${repo}: ${asMessage(cause)}` };
      }
    }),
  );

  const permissions = settled.flatMap((item) => (item.permission === null ? [] : [item.permission]));
  const errors = settled.flatMap((item) => (item.error === null ? [] : [item.error]));
  const isOperator = permissions.some((item) => item.push || item.admin);
  const missing = permissions.filter((item) => !item.push && !item.admin).map((item) => item.repo);
  const defaultBranch =
    permissions.find((item) => item.repo === CORE_REPO)?.defaultBranch ??
    permissions[0]?.defaultBranch ??
    'main';

  let note: string | null = null;
  if (unique.length === 0) {
    note = 'Репозитории workflow не определены: действия запусков недоступны.';
  } else if (!isOperator) {
    note =
      'Действия доступны только оператору с push-доступом к репозиториям workflow ' +
      '(fah-core/fah-work); история остаётся видимой.' +
      (errors.length > 0 ? ` Права не удалось проверить: ${errors.join('; ')}` : '');
  } else if (errors.length > 0) {
    note = `Права некоторых репозиториев не удалось проверить: ${errors.join('; ')}`;
  } else if (missing.length > 0) {
    note = `Нет push-доступа: ${missing.join(', ')}. Запуск workflow в этих репозиториях недоступен, история видна.`;
  }
  return { isOperator, defaultBranch, note, repos: permissions };
}

/** Разбор GET /repos/{repo}: права push/admin и default_branch по одному репо. */
export function parseRepoPermission(repo: string, payload: unknown): RepoPermission {
  const record = isRecord(payload) ? payload : {};
  const permissions = isRecord(record.permissions) ? record.permissions : {};
  const defaultBranch =
    typeof record.default_branch === 'string' && record.default_branch !== ''
      ? record.default_branch
      : 'main';
  return {
    repo,
    push: permissions.push === true,
    admin: permissions.admin === true,
    defaultBranch,
  };
}

/** История прогонов по именам resolved-workflow; ошибки per-repo изолированы. */
export async function loadRunsHistory(
  accessToken: string | null,
  workflows: readonly ResolvedWorkflow[],
  options: RunsRequestOptions = {},
): Promise<RunHistoryResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const errors: string[] = [];
  if (workflows.length === 0) return { runs: [], errors };

  const namesByRepo = new Map<string, Set<string>>();
  for (const workflow of workflows) {
    const set = namesByRepo.get(workflow.repo) ?? new Set<string>();
    set.add(workflow.name);
    namesByRepo.set(workflow.repo, set);
  }

  const runs = await Promise.all(
    [...namesByRepo.entries()].map(async ([repo, names]): Promise<RunRecord[]> => {
      try {
        const payload = await requestJson(
          `${GITHUB_API_URL}/repos/${repo}/actions/runs?per_page=${RUNS_PAGE_SIZE}`,
          accessToken,
          fetchImpl,
          options.signal,
          timeoutMs,
        );
        if (!isRecord(payload) || !Array.isArray(payload.workflow_runs)) {
          throw new Error('GitHub runs response must contain workflow_runs array');
        }
        const mapped: RunRecord[] = [];
        for (const item of payload.workflow_runs) {
          const run = mapWorkflowRun(item, repo);
          if (run !== null && names.has(run.workflowName)) mapped.push(run);
        }
        return mapped;
      } catch (cause) {
        if (isAbort(cause)) throw cause;
        errors.push(`История прогонов ${repo} недоступна: ${asMessage(cause)}`);
        return [];
      }
    }),
  );

  const merged = runs
    .flat()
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
  accessToken: string | null,
  workflow: ResolvedWorkflow,
  options: RunsRequestOptions = {},
): Promise<InputsSchemaResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (workflow.path === '') {
    return { schema: FALLBACK_INPUT_SCHEMAS[workflow.key], source: 'fallback', note: 'Путь workflow-файла неизвестен: форма собрана по базовым inputs.' };
  }
  const combined = fetchSignal(options.signal, timeoutMs);
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${workflow.repo}/contents/${workflow.path}`,
      accessToken,
      'application/vnd.github.raw+json',
      'GET',
      fetchImpl,
      combined.signal,
      timeoutMs,
    );
    // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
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
    if (options.signal?.aborted) throw cause;
    // Таймаут чтения тела может прийти как сырой AbortError от fetch-реализации:
    // отличаем его по combined.signal (TimeoutError), внешнюю отмену пробрасываем.
    if (isAbort(cause) && !isTimeoutAbort(combined.signal)) throw cause;
    const reason = isTimeoutAbort(combined.signal)
      ? `GitHub API не ответил за ${timeoutMs} мс`
      : asMessage(cause);
    return {
      schema: FALLBACK_INPUT_SCHEMAS[workflow.key],
      source: 'fallback',
      note: `Inputs «${workflow.name}» не удалось прочитать (${reason}): форма собрана по базовым inputs.`,
    };
  } finally {
    combined.cleanup();
  }
}

/**
 * Ручной запуск существующего workflow через workflow_dispatch.
 *
 * GitHub отвечает на dispatch по-разному: REST docs описывают 204 без тела,
 * но живой API может вернуть 200 с `{workflow_run_id, run_url, html_url}`.
 * Успехом считаем 200/201/204: при 200 с телом отдаём точную ссылку run
 * (html_url, затем run_url), иначе — runs-страницу workflow; workflow_run_id
 * сохраняется независимо от наличия ссылки. Авторетрая нет:
 * повторный dispatch мог бы запустить workflow дважды.
 */
export async function dispatchWorkflow(
  accessToken: string,
  workflow: ResolvedWorkflow,
  ref: string,
  inputs: Record<string, string>,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (ref.trim() === '') {
    return { ok: false, kind: 'validation', message: 'Не определён ref (default branch) для запуска.' };
  }
  const combined = fetchSignal(options.signal, timeoutMs);
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${workflow.repo}/actions/workflows/${workflow.workflowId}/dispatches`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      combined.signal,
      timeoutMs,
      JSON.stringify({ ref: ref.trim(), inputs }),
    );
    if (response.status === 204 || response.status === 201) {
      return dispatchAccepted(workflow, ref.trim());
    }
    if (response.status === 200) {
      const text = await safeText(response, combined.signal, timeoutMs);
      const payload = parseJson(text);
      const runLink = dispatchRunLink(payload, workflow.repo);
      const runId = dispatchRunId(payload);
      if (runLink !== null) {
        return {
          ok: true,
          link: runLink,
          detail: `Запуск отправлен: ${workflow.name} @ ${ref.trim()}${runId !== null ? ` (run ${runId})` : ''}.`,
          runId,
        };
      }
      return dispatchAccepted(workflow, ref.trim(), runId);
    }
    const text = await safeText(response, combined.signal, timeoutMs);
    if (!response.ok) return githubActionFailure(response.status, text);
    return {
      ok: false,
      kind: 'response',
      message: `GitHub ответил ${response.status} без подтверждения запуска; проверьте список прогонов перед повтором.`,
    };
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    if (isAbort(cause)) throw cause;
    if (isTimeoutAbort(combined.signal)) {
      return { ok: false, kind: 'network', message: timeoutMessage('запуска workflow', timeoutMs) };
    }
    return { ok: false, kind: 'network', message: networkMessage('запуска workflow') };
  } finally {
    combined.cleanup();
  }
}

/** Успех dispatch без точной ссылки run: runs-страница workflow (+ runId, если он есть). */
function dispatchAccepted(
  workflow: ResolvedWorkflow,
  ref: string,
  runId: number | null = null,
): WorkflowActionResult {
  const runsUrl = workflow.path === ''
    ? `https://github.com/${workflow.repo}/actions`
    : `https://github.com/${workflow.repo}/actions/workflows/${workflow.path.split('/').pop()}`;
  return {
    ok: true,
    link: runsUrl,
    detail: `Запуск отправлен: ${workflow.name} @ ${ref}${runId !== null ? ` (run ${runId})` : ''}.`,
    ...(runId !== null ? { runId } : {}),
  };
}

/**
 * Точная ссылка run из ответа dispatch: сначала браузерный html_url, затем
 * run_url. Принимаются только настоящие run-URL этого workflow-репозитория
 * (host + path + owner/repo), а не любая непустая строка из тела ответа.
 */
function dispatchRunLink(payload: unknown, repo: string): string | null {
  if (!isRecord(payload)) return null;
  const htmlUrl = payload.html_url;
  if (typeof htmlUrl === 'string' && isRunUrl(htmlUrl.trim(), 'html', repo)) return htmlUrl.trim();
  const runUrl = payload.run_url;
  if (typeof runUrl === 'string' && isRunUrl(runUrl.trim(), 'api', repo)) return runUrl.trim();
  return null;
}

/**
 * run-URL GitHub для конкретного репозитория:
 * https://github.com/{owner}/{repo}/actions/runs/{id} (html) или api-вариант.
 * owner/repo сверяются с workflow.repo: чужие run не принимаются даже с того
 * же host (защита в глубину от подмены тела ответа).
 */
function isRunUrl(value: string, kind: 'html' | 'api', repo: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const match =
    kind === 'html'
      ? url.host === 'github.com'
        ? /^\/([^/]+)\/([^/]+)\/actions\/runs\/\d+(?:\/.*)?$/.exec(url.pathname)
        : null
      : url.host === 'api.github.com'
        ? /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/\d+$/.exec(url.pathname)
        : null;
  if (match === null) return false;
  return `${match[1]}/${match[2]}`.toLowerCase() === repo.toLowerCase();
}

/** workflow_run_id из ответа dispatch; null для отсутствующего/malformed значения. */
function dispatchRunId(payload: unknown): number | null {
  if (!isRecord(payload)) return null;
  const id = payload.workflow_run_id;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
}

/** Отмена активного run (queued/in_progress); 409 и ошибки прав видны явно. */
export async function cancelWorkflowRun(
  accessToken: string,
  run: RunRecord,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const combined = fetchSignal(options.signal, timeoutMs);
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${run.repo}/actions/runs/${run.id}/cancel`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      combined.signal,
      timeoutMs,
    );
    if (response.status === 202 || response.status === 200) {
      return { ok: true, link: run.htmlUrl, detail: `Отмена запрошена для run ${run.id}.` };
    }
    const text = await safeText(response, combined.signal, timeoutMs);
    if (!response.ok) return githubActionFailure(response.status, text);
    return {
      ok: false,
      kind: 'response',
      message: `GitHub ответил ${response.status} на cancel; проверьте статус прогона в списке.`,
    };
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    if (isAbort(cause)) throw cause;
    if (isTimeoutAbort(combined.signal)) {
      return { ok: false, kind: 'network', message: timeoutMessage('отмены прогона', timeoutMs) };
    }
    return { ok: false, kind: 'network', message: networkMessage('отмены прогона') };
  } finally {
    combined.cleanup();
  }
}

/**
 * Комментарий к задаче fah-core: retry («/harness retry») или audit
 * (issue #15). Возвращает ссылку на созданный комментарий.
 */
export async function postIssueComment(
  accessToken: string,
  issueNumber: number,
  body: string,
  options: RunsRequestOptions = {},
): Promise<WorkflowActionResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { ok: false, kind: 'validation', message: 'Номер задачи должен быть положительным целым числом.' };
  }
  const combined = fetchSignal(options.signal, timeoutMs);
  try {
    const response = await request(
      `${GITHUB_API_URL}/repos/${CORE_REPO}/issues/${issueNumber}/comments`,
      accessToken,
      'application/vnd.github+json',
      'POST',
      fetchImpl,
      combined.signal,
      timeoutMs,
      JSON.stringify({ body }),
    );
    const text = await safeText(response, combined.signal, timeoutMs);
    if (!response.ok) return githubActionFailure(response.status, text);
    const payload = parseJson(text);
    const link = isRecord(payload) ? commentLink(payload.html_url, issueNumber) : null;
    if (link !== null) {
      return { ok: true, link, detail: `Комментарий к #${issueNumber} создан.` };
    }
    return {
      ok: false,
      kind: 'response',
      message: `GitHub не подтвердил комментарий к #${issueNumber}: в ответе нет ссылки. Проверьте issue перед повтором.`,
    };
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    if (isAbort(cause)) throw cause;
    if (isTimeoutAbort(combined.signal)) {
      return { ok: false, kind: 'network', message: timeoutMessage(`комментария к #${issueNumber}`, timeoutMs) };
    }
    return { ok: false, kind: 'network', message: networkMessage(`комментария к #${issueNumber}`) };
  } finally {
    combined.cleanup();
  }
}

/**
 * Каноническая ссылка на созданный комментарий fah-core: только
 * https://github.com/{CORE_REPO}/issues/{issueNumber}#issuecomment-<id>
 * без userinfo/query/чужих сегментов. В отличие от dispatchRunLink,
 * подменённый html_url не пропускается: ссылка собирается заново из
 * проверенных частей, иначе null (fail-closed).
 */
function commentLink(value: unknown, issueNumber: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.host !== 'github.com' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== `/${CORE_REPO}/issues/${issueNumber}` ||
    url.search !== ''
  ) {
    return null;
  }
  const match = /^#issuecomment-(\d+)$/.exec(url.hash);
  if (match === null) return null;
  return `https://github.com/${CORE_REPO}/issues/${issueNumber}#issuecomment-${match[1]}`;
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
      message: `Нет прав на действие (403): нужен push-доступ оператора к fah-core (Actions: write).${detail !== '' ? ` GitHub: ${detail}` : ''}`,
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
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const combined = fetchSignal(signal, timeoutMs);
  try {
    const response = await request(
      url,
      accessToken,
      'application/vnd.github+json',
      'GET',
      fetchImpl,
      combined.signal,
      timeoutMs,
    );
    // Тело читается под тем же таймаутом: зависший ответ тоже отменяется.
    const text = await safeText(response, combined.signal, timeoutMs);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('GitHub вернул некорректный JSON.');
    }
  } finally {
    combined.cleanup();
  }
}

async function request(
  url: string,
  accessToken: string | null,
  accept: string,
  method: 'GET' | 'POST',
  fetchImpl: typeof fetch,
  combined: AbortSignal,
  timeoutMs: number,
  body?: string,
): Promise<Response> {
  combined.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        ...(accessToken !== null ? { Authorization: `Bearer ${accessToken}` } : {}),
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' && body !== undefined ? { body } : {}),
      signal: combined,
    });
  } catch (cause) {
    if (isTimeoutAbort(combined)) {
      throw new Error(`GitHub API не ответил за ${timeoutMs} мс. Проверьте соединение и попробуйте ещё раз.`);
    }
    if (combined.aborted || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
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

function timeoutMessage(action: string, timeoutMs: number): string {
  return `GitHub API не ответил за ${timeoutMs} мс во время ${action}. Проверьте соединение и попробуйте ещё раз.`;
}

async function safeText(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    // Отмена/таймаут чтения тела не маскируются под пустой ответ:
    // причина пробрасывается, вызывающий отличает внешний abort от таймаута.
    if (isTimeoutAbort(signal)) {
      throw new Error(`GitHub API не ответил за ${timeoutMs} мс. Проверьте соединение и попробуйте ещё раз.`);
    }
    if (signal.aborted || isAbort(cause)) throw cause;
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
