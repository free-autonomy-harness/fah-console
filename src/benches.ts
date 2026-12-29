/**
 * Раздел «Бенчи»: реальные результаты Harness2 bench из живых прогонов агента.
 *
 * Источник — только существующие данные GitHub Actions (endpoint'ы не
 * выдумываются):
 *
 * 1. GET /repos/{workRepo}/actions/workflows/{workflow}/runs — последние
 *    прогоны workflow `work / agent` (fah-work, workflow_dispatch, заголовок
 *    «agent <target> issue-<N>»).
 * 2. GET /repos/{workRepo}/actions/runs/{run_id}/jobs — шаги прогона; шаг с
 *    именем, начинающимся с «Bench report» (Harness2 bench, post-publish),
 *    даёт честный статус бенча: success | failure | skipped | pending |
 *    not-found.
 *
 * Честные состояния: прогонов нет — empty (фейковых результатов нет);
 * ошибка GitHub/сети — ok:false с причиной; jobs отдельного прогона не
 * загрузились — запись остаётся с benchConclusion 'pending' (неизвестно) и
 * предупреждением, а не выдуманным успехом/провалом. Запросы — только GET;
 * токен сессии опционален (гость читает публичные прогоны без Authorization).
 */

import {
  BENCH_RUNS_LIMIT,
  BENCH_STEP_PREFIX,
  BENCH_WORKFLOW_KEY,
  BENCH_WORKFLOW_NAME,
} from './config';
import { DEFAULT_FETCH_TIMEOUT_MS, fetchSignal, isTimeoutAbort } from './auth/fetchTimeout';
import { getStatusMessage, loadWorkflowCatalog, parseRunTargetIssue } from './runs';

export { BENCH_STEP_PREFIX };

const GITHUB_API_URL = 'https://api.github.com';
const WORKFLOWS_PAGE_SIZE = 100;
const JOBS_PAGE_SIZE = 100;

/** Ключи, по которым ищем шаг бенча среди шагов job'а (точный префикс без регистра). */
function isBenchStepName(name: string): boolean {
  return name.trim().toLowerCase().startsWith(BENCH_STEP_PREFIX.toLowerCase());
}

/**
 * Итог бенча по шагу прогона. pending — шаг/прогон ещё не завершён или
 * jobs временно недоступны (статус честно «неизвестно/идёт», не выдумывается).
 */
export type BenchConclusion = 'success' | 'failure' | 'skipped' | 'pending' | 'not-found';

export interface BenchEntry {
  /** id прогона (= runId; оставлен алиасом для явного контракта). */
  id: number;
  runId: number;
  /** Заголовок прогона (display_title), напр. «agent console issue-42». */
  title: string;
  /** Ссылка на прогон в GitHub UI (только https). */
  runUrl: string;
  createdAt: string;
  /** Статус прогона GitHub: completed | in_progress | queued | … */
  runStatus: string;
  /** Заключение прогона GitHub (success/failure/… или null для идущего). */
  runConclusion: string | null;
  /** Итог шага «Bench report …»; pending — прогон ещё идёт/jobs недоступны. */
  benchConclusion: BenchConclusion;
  /** Цель из заголовка «agent <target> issue-<N>», если распарсилась. */
  targetLabel: string | null;
  /** Номер issue из заголовка, если распарсился. */
  issueNumber: number | null;
}

export type BenchesLoadResult =
  | {
      ok: true;
      entries: BenchEntry[];
      /** Страница прогонов workflow (GitHub UI), если workflow найден. */
      workflowRunsUrl: string | null;
      warnings: string[];
      /**
       * Прогоны не загрузились: пустой список нельзя выдавать за «прогонов
       * нет» — UI показывает только предупреждение.
       */
      runsUnavailable?: boolean;
    }
  | { ok: false; message: string };

export interface BenchesRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Таймаут одного запроса (fetch + чтение тела), мс. */
  timeoutMs?: number;
}

export interface ParsedBenchRun {
  runId: number;
  title: string;
  runUrl: string;
  createdAt: string;
  runStatus: string;
  runConclusion: string | null;
  targetLabel: string | null;
  issueNumber: number | null;
}

// ---------------------------------------------------------------------------
// Чистые парсеры (без Date.now/random — детерминированы для тестов)
// ---------------------------------------------------------------------------

/**
 * Разбор display_title прогона агента: «agent <target> issue-<N>» (как
 * называет прогоны harness и workflow_dispatch) плюс терпимый fallback на
 * общий parseRunTargetIssue для прочих заголовков. Возвращает target и issue.
 */
export function parseAgentRunTitle(title: string): { target: string | null; issue: number | null } {
  const trimmed = title.trim();
  if (trimmed === '') return { target: null, issue: null };
  const strict = /^agent\s+([A-Za-z0-9][A-Za-z0-9_-]*)\s+issue[-_/]?(\d+)\b/i.exec(trimmed);
  if (strict !== null) {
    const issue = Number(strict[2]);
    return {
      target: strict[1]!.toLowerCase(),
      issue: Number.isInteger(issue) && issue > 0 ? issue : null,
    };
  }
  const fallback = parseRunTargetIssue(trimmed);
  return {
    target: fallback.target,
    issue: fallback.issue !== null && fallback.issue > 0 ? fallback.issue : null,
  };
}

/** Ссылка на прогон принимается только https без userinfo/порта; иначе null. */
function safeRunUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      url.hostname === '' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== ''
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Разбор ответа GET /repos/{repo}/actions/workflows/{id}/runs (или /actions/runs):
 * маппит только завершённые и идущие прогоны, malformed записи отбрасываются.
 * Бросает ошибку на malformed верхнем уровне (нет workflow_runs).
 */
export function parseBenchRunsPayload(payload: unknown, workRepo: string): ParsedBenchRun[] {
  if (!isRecord(payload) || !Array.isArray(payload.workflow_runs)) {
    throw new Error('GitHub runs response must contain workflow_runs array');
  }
  const runs: ParsedBenchRun[] = [];
  for (const item of payload.workflow_runs) {
    const mapped = mapBenchRun(item, workRepo);
    if (mapped !== null) runs.push(mapped);
  }
  return runs;
}

/** Терпимый маппер одного прогона; null — malformed запись. */
export function mapBenchRun(payload: unknown, workRepo: string): ParsedBenchRun | null {
  if (!isRecord(payload)) return null;
  const runId = payload.id;
  const status = typeof payload.status === 'string' ? payload.status.trim() : '';
  const createdAt = typeof payload.created_at === 'string' ? payload.created_at : '';
  if (
    typeof runId !== 'number' ||
    !Number.isInteger(runId) ||
    runId <= 0 ||
    status === '' ||
    !isValidDate(createdAt)
  ) {
    return null;
  }
  const runUrl =
    safeRunUrl(payload.html_url) ?? `https://github.com/${workRepo}/actions/runs/${runId}`;
  const conclusion =
    typeof payload.conclusion === 'string' && payload.conclusion !== ''
      ? payload.conclusion
      : null;
  const rawTitle = typeof payload.display_title === 'string' ? payload.display_title.trim() : '';
  const title = rawTitle !== '' ? rawTitle : typeof payload.name === 'string' ? payload.name.trim() : '';
  if (title === '') return null;
  const parsed = parseAgentRunTitle(rawTitle);
  return {
    runId,
    title,
    runUrl,
    createdAt,
    runStatus: status,
    runConclusion: conclusion,
    targetLabel: parsed.target,
    issueNumber: parsed.issue,
  };
}

/**
 * Итог шага «Bench report …» по одному job'у/шагу; null — шага бенча нет.
 * GitHub отдаёт conclusion шага: success | failure | skipped | cancelled |
 * timed_out | neutral | action_required | stale | '' (ещё идёт) | null.
 * Любое не-success и не-skipped — честный 'failure' (бенч не прошёл).
 */
function conclusionFromStep(step: Record<string, unknown>): BenchConclusion | null {
  const status = typeof step.status === 'string' ? step.status.trim() : '';
  const conclusion = typeof step.conclusion === 'string' ? step.conclusion.trim() : null;
  if (status !== '' && status !== 'completed') return 'pending';
  if (conclusion === null || conclusion === '') return 'pending';
  if (conclusion === 'success') return 'success';
  if (conclusion === 'skipped') return 'skipped';
  return 'failure';
}

/**
 * Разбор ответа GET /repos/{repo}/actions/runs/{run_id}/jobs: находит шаг с
 * именем, начинающимся с «Bench report» (без учёта регистра), в любом job'е.
 * Возвращает success/failure/skipped/pending (job/шаг ещё идёт) или
 * not-found (шага нет). Бросает ошибку на malformed верхнем уровне.
 */
export function extractBenchConclusion(jobsPayload: unknown): BenchConclusion {
  if (!isRecord(jobsPayload) || !Array.isArray(jobsPayload.jobs)) {
    throw new Error('GitHub jobs response must contain jobs array');
  }
  // Если шаг найден и завершён — возвращаем его итог; если встречается
  // несколько (например, матрица) — приоритет у провала, затем pending.
  const found: BenchConclusion[] = [];
  for (const job of jobsPayload.jobs) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      if (!isRecord(step)) continue;
      const name = typeof step.name === 'string' ? step.name : '';
      if (!isBenchStepName(name)) continue;
      const conclusion = conclusionFromStep(step);
      if (conclusion !== null) found.push(conclusion);
    }
  }
  if (found.length === 0) return 'not-found';
  if (found.includes('failure')) return 'failure';
  if (found.includes('pending')) return 'pending';
  if (found.includes('success')) return 'success';
  if (found.includes('skipped')) return 'skipped';
  return 'not-found';
}

/**
 * Финальный итог бенча с учётом статуса прогона: если прогон ещё не
 * завершён (in_progress/queued/…), итог шага не может считаться финальным —
 * честный pending. Если прогон завершён — итог шага как есть.
 */
export function resolveBenchConclusion(runStatus: string, fromJobs: BenchConclusion): BenchConclusion {
  if (runStatus !== 'completed') return 'pending';
  return fromJobs;
}

// ---------------------------------------------------------------------------
// Загрузка (только GET; токен опционален)
// ---------------------------------------------------------------------------

/**
 * Загрузка бенчей: последние прогоны `work / agent` + итог шага «Bench report»
 * по каждому. Ошибка загрузки списка прогонов → ok:false; ошибка jobs
 * отдельного прогона → запись остаётся с честным pending и warning.
 */
export async function loadBenchEntries(
  accessToken: string | null,
  options: BenchesRequestOptions = {},
): Promise<BenchesLoadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { signal } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const warnings: string[] = [];

  let workflowRunsUrl: string | null = null;
  let runsRepo: string | null = null;
  let runs: ParsedBenchRun[] | null = null;
  let runsError: string | null = null;
  try {
    const catalog = await loadWorkflowCatalog(accessToken, { fetchImpl, signal, timeoutMs });
    const workflow = catalog.workflows.find((item) => item.key === BENCH_WORKFLOW_KEY) ?? null;
    if (workflow === null) {
      runsError = `workflow «${BENCH_WORKFLOW_NAME}» не найден в каталоге workflow.`;
    } else {
      runsRepo = workflow.repo;
      workflowRunsUrl =
        workflow.path !== ''
          ? `https://github.com/${workflow.repo}/actions/workflows/${workflow.path.split('/').pop()}`
          : `https://github.com/${workflow.repo}/actions`;
      const payload = await requestJson(
        `${GITHUB_API_URL}/repos/${workflow.repo}/actions/workflows/${workflow.workflowId}/runs?per_page=${WORKFLOWS_PAGE_SIZE}`,
        accessToken,
        fetchImpl,
        signal,
        timeoutMs,
      );
      const parsed = parseBenchRunsPayload(payload, workflow.repo);
      runs = parsed
        .filter((run) => run.runStatus === 'completed' || run.runStatus === 'in_progress')
        .sort(
          (left, right) =>
            Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.runId - left.runId,
        )
        .slice(0, BENCH_RUNS_LIMIT);
    }
  } catch (cause) {
    throwIfAborted(signal, cause);
    runsError = asMessage(cause);
  }

  if (runs === null || runsRepo === null) {
    return {
      ok: false,
      message: `Не удалось загрузить бенчи. Прогоны workflow: ${runsError ?? 'недоступны'}. Попробуйте «Повторить».`,
    };
  }

  const entries: BenchEntry[] = [];
  for (const run of runs) {
    let fromJobs: BenchConclusion;
    if (run.runStatus !== 'completed') {
      // Прогон ещё идёт: шаг бенча мог не начаться — не тратим запрос и не
      // выдаём незавершённый шаг за финальный итог.
      fromJobs = 'pending';
    } else {
      try {
        const jobsPayload = await requestJson(
          `${GITHUB_API_URL}/repos/${runsRepo}/actions/runs/${run.runId}/jobs?per_page=${JOBS_PAGE_SIZE}`,
          accessToken,
          fetchImpl,
          signal,
          timeoutMs,
        );
        fromJobs = extractBenchConclusion(jobsPayload);
      } catch (cause) {
        throwIfAborted(signal, cause);
        // Jobs конкретного прогона не загрузились: честный pending + warning,
        // чтобы не выдумать ни успех, ни провал бенча.
        fromJobs = 'pending';
        warnings.push(`Шаги прогона ${run.runId} не загрузились: ${asMessage(cause)}`);
      }
    }
    entries.push({
      id: run.runId,
      runId: run.runId,
      title: run.title,
      runUrl: run.runUrl,
      createdAt: run.createdAt,
      runStatus: run.runStatus,
      runConclusion: run.runConclusion,
      benchConclusion: resolveBenchConclusion(run.runStatus, fromJobs),
      targetLabel: run.targetLabel,
      issueNumber: run.issueNumber,
    });
  }

  return {
    ok: true,
    entries,
    workflowRunsUrl,
    warnings,
    runsUnavailable: false,
  };
}

async function requestJson(
  url: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown> {
  signal?.throwIfAborted();
  const combined = fetchSignal(signal, timeoutMs);
  let response: Response;
  let text: string;
  try {
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          ...(accessToken !== null ? { Authorization: `Bearer ${accessToken}` } : {}),
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: combined.signal,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) throw timeoutError(timeoutMs);
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      throw new Error('GitHub API недоступен. Проверьте соединение и попробуйте ещё раз.');
    }
    if (!response.ok) throw new Error(getStatusMessage(response.status));
    try {
      text = await safeText(response, combined.signal);
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (isTimeoutAbort(combined.signal)) throw timeoutError(timeoutMs);
      throw cause;
    }
  } finally {
    combined.cleanup();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('GitHub вернул некорректный JSON.');
  }
}

function timeoutError(timeoutMs: number): Error {
  return new Error(`GitHub API не ответил за ${timeoutMs} мс. Проверьте соединение и попробуйте ещё раз.`);
}

async function safeText(response: Response, signal: AbortSignal): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause;
    }
    return '';
  }
}

function throwIfAborted(signal: AbortSignal | undefined, cause: unknown): void {
  if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
    throw cause instanceof Error ? cause : new Error('AbortError');
  }
}

function asMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isValidDate(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
