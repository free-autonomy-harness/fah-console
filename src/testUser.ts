/**
 * Раздел «Результаты test-user» (P6.5).
 *
 * Данные — только существующие источники харнеса, endpoint'ы не выдумываются:
 *
 * 1. Сводки ежедневного test-user в дневнике fah-core (#15): комментарии с
 *    маркером `<!-- test-user:verdict -->` и полями «Проект/Вердикт/Дата/
 *    Расхождений/Новых задач/Живой URL/Ишью» (формат пишет
 *    `work/scripts/test_user.py`, разбирает `core/scripts/daily.py`). Это
 *    каноничный источник дневного дайджеста.
 * 2. Прогоны существующего workflow `work / test-user` (резолвится тем же
 *    каталогом, что раздел «Прогоны»: манифесты targets core/work →
 *    `/actions/workflows`; прогоны читаются workflow-эндпоинтом). Связка
 *    «прогон ↔ вердикт» по времени двусмысленна (daily диспатчит проекты в
 *    одну секунду), поэтому пара «вердикт+прогон» не выдумывается: вердикты
 *    и последние прогоны показываются честными отдельными списками.
 * 3. Обогащение из учредительного issue проекта: последний полный вердикт
 *    с маркером `<!-- harness-test-user v1 -->` даёт краткую причину
 *    (первый пункт «Сломано/раздражает») и ссылки на PR, если они там есть.
 *
 * Честные состояния: нет сводок и прогонов — понятный empty (test-user
 * может быть на паузе, фейковые результаты не показываются), недоступны
 * оба источника — error с причиной, недоступен один — данные другого плюс
 * предупреждение. Запросы — только GET токеном текущей OAuth-сессии.
 */

import { TEST_USER_DIARY_ISSUE_NUMBER, TEST_USER_REPO, TEST_USER_RUNS_LIMIT, TEST_USER_VERDICT_LIMIT } from './config';
import { getStatusMessage, loadWorkflowCatalog, mapWorkflowRun } from './runs';
import type { RunRecord } from './runs';

const GITHUB_API_URL = 'https://api.github.com';

/** Маркер короткой сводки вердикта в дневнике (пишет test_user.py). */
export const TEST_USER_DIARY_MARKER = '<!-- test-user:verdict -->';

/** Маркер полного комментария-вердикта в учредительном issue проекта. */
export const TEST_USER_VERDICT_COMMENT_MARKER = '<!-- harness-test-user v1 -->';

const COMMENTS_PAGE_SIZE = 100;
const DIARY_MAX_PAGES = 10;
const ISSUE_MAX_PAGES = 3;
const RUNS_PAGE_SIZE = 10;
const REASON_MAX_CHARS = 240;

const KNOWN_VERDICTS = new Set(['done', 'continue', 'new_tasks']);

export interface TestUserDiaryFields {
  project?: string;
  verdict?: string;
  date?: string;
  mismatches?: string;
  tasks?: string;
  liveUrl?: string;
  issueUrl?: string;
}

/** Подписи полей сводки дневника -> технические ключи (как в daily.py). */
const DIARY_FIELDS: Record<string, keyof TestUserDiaryFields> = {
  'Проект': 'project',
  'Вердикт': 'verdict',
  'Дата': 'date',
  'Расхождений': 'mismatches',
  'Новых задач': 'tasks',
  'Живой URL': 'liveUrl',
  'Ишью': 'issueUrl',
};

export interface TestUserPrLink {
  url: string;
  number: number;
}

export interface TestUserVerdictEntry {
  /** Живой проект (alias из сводки дневника), если указан. */
  project: string | null;
  /** Нормализованный токен вердикта: done | continue | new_tasks | прочее слово | null. */
  verdictToken: string | null;
  /** Сырая строка вердикта из сводки (например «continue ⚠️»). */
  verdictRaw: string | null;
  /** Подпись даты из сводки («Дата: …»), если есть. */
  dateLabel: string | null;
  mismatches: number | null;
  tasks: number | null;
  liveUrl: string | null;
  issueUrl: string | null;
  issueRepo: string | null;
  issueNumber: number | null;
  /** Ссылка на комментарий-сводку в дневнике. */
  commentUrl: string;
  createdAt: string;
  /** Краткая причина из полного вердикта проекта (первый пункт проблем), если найдена. */
  reason: string | null;
  prLinks: TestUserPrLink[];
}

export interface TestUserRunEntry {
  id: number;
  runNumber: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  /** Краткая причина, если прогон не завершился успешно; иначе null. */
  failureReason: string | null;
}

export type TestUserLoadResult =
  | {
      ok: true;
      verdicts: TestUserVerdictEntry[];
      runs: TestUserRunEntry[];
      /** Страница прогонов workflow (GitHub UI), если workflow найден. */
      workflowRunsUrl: string | null;
      warnings: string[];
      /**
       * Дневник не загрузился: отсутствие сводок при этом нельзя выдавать
       * за «свежих сводок нет» — показываются только warning.
       */
      diaryUnavailable?: boolean;
      /** Прогоны не загрузились: аналогично, «прогоны не найдены» не утверждается. */
      runsUnavailable?: boolean;
    }
  | { ok: false; message: string };

export interface TestUserRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** Человеческая подпись токена вердикта. */
export function verdictLabel(token: string | null): string {
  switch (token) {
    case 'done':
      return 'выполнено';
    case 'continue':
      return 'остались пробелы';
    case 'new_tasks':
      return 'нужны доработки';
    case null:
      return 'вердикт не указан';
    default:
      return token;
  }
}

/** Первое слово сырой строки вердикта в токен («continue ⚠️» -> «continue»). */
export function normalizeVerdictToken(raw: string | null): string | null {
  if (raw === null) return null;
  const first = raw.trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z_]/g, '') ?? '';
  return first === '' ? null : first;
}

export function isKnownVerdict(token: string | null): boolean {
  return token !== null && KNOWN_VERDICTS.has(token);
}

/**
 * Разбор полей сводки дневника — зеркало `parse_test_user_fields` из
 * fah-core/scripts/daily.py: строки «- Подпись: значение», неизвестные
 * подписи игнорируются.
 */
export function parseTestUserDiaryFields(body: string): TestUserDiaryFields {
  const fields: TestUserDiaryFields = {};
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith('-')) continue;
    const content = text.replace(/^-+/, '').trim();
    const colon = content.indexOf(':');
    if (colon < 0) continue;
    const key = DIARY_FIELDS[content.slice(0, colon).trim()];
    if (key !== undefined) fields[key] = content.slice(colon + 1).trim();
  }
  return fields;
}

function parseCount(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function httpsUrlOrNull(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Разбор ссылки issue GitHub в {repo, number}; null — не похожа на issue-ссылку. */
export function parseIssueRef(value: string | null): { repo: string; number: number } | null {
  if (value === null) return null;
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\/?(?:[?#].*)?$/.exec(value.trim());
  if (match === null) return null;
  const number = Number(match[3]);
  return Number.isInteger(number) && number > 0 ? { repo: `${match[1]}/${match[2]}`, number } : null;
}

/**
 * Маппер одного комментария дневника в сводку вердикта; null — нет маркера
 * или битые обязательные поля (дата/ссылка). Ссылка на комментарий
 * строится из repo/issue/id, только если html_url отсутствует.
 */
export function mapDiaryVerdict(comment: unknown): TestUserVerdictEntry | null {
  if (!isRecord(comment) || typeof comment.body !== 'string') return null;
  if (!comment.body.includes(TEST_USER_DIARY_MARKER)) return null;
  const createdAt = typeof comment.created_at === 'string' ? comment.created_at : '';
  if (!isValidDate(createdAt)) return null;
  const id = comment.id;
  const commentUrl =
    typeof comment.html_url === 'string' && comment.html_url !== ''
      ? comment.html_url
      : typeof id === 'number' && Number.isInteger(id) && id > 0
        ? `https://github.com/${TEST_USER_REPO}/issues/${TEST_USER_DIARY_ISSUE_NUMBER}#issuecomment-${id}`
        : null;
  if (commentUrl === null) return null;

  const fields = parseTestUserDiaryFields(comment.body);
  const issueRef = parseIssueRef(fields.issueUrl ?? null);
  const verdictRaw = fields.verdict?.trim() ? fields.verdict.trim() : null;
  return {
    project: fields.project?.trim() ? fields.project.trim() : null,
    verdictToken: normalizeVerdictToken(verdictRaw),
    verdictRaw,
    dateLabel: fields.date?.trim() ? fields.date.trim() : null,
    mismatches: parseCount(fields.mismatches),
    tasks: parseCount(fields.tasks),
    liveUrl: httpsUrlOrNull(fields.liveUrl),
    issueUrl: issueRef !== null ? fields.issueUrl!.trim() : httpsUrlOrNull(fields.issueUrl),
    issueRepo: issueRef?.repo ?? null,
    issueNumber: issueRef?.number ?? null,
    commentUrl,
    createdAt,
    reason: null,
    prLinks: [],
  };
}

/**
 * Краткая причина из полного комментария-вердикта: первый пункт раздела
 * «Сломано/раздражает», иначе «Не хватает относительно ишью». Markdown
 * лёгкая чистка (жир, ссылки), обрезка по словам до REASON_MAX_CHARS.
 */
export function extractVerdictReason(body: string): string | null {
  const sections = ['Сломано/раздражает', 'Не хватает относительно ишью'];
  const lines = body.split(/\r?\n/);
  for (const section of sections) {
    const headingAt = lines.findIndex((line) => line.trim().replace(/^#+\s*/, '').trim() === section);
    if (headingAt < 0) continue;
    for (let index = headingAt + 1; index < lines.length; index += 1) {
      const trimmed = lines[index]!.trim();
      if (/^#{2,3}\s/.test(trimmed)) break;
      const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
      if (bullet !== null) {
        const cleaned = cleanReasonText(bullet[1]!);
        if (cleaned !== '') return truncateReason(cleaned);
      }
    }
  }
  return null;
}

function cleanReasonText(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateReason(value: string): string {
  if (value.length <= REASON_MAX_CHARS) return value;
  const cut = value.slice(0, REASON_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

const PR_URL_PATTERN =
  /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?=[\s)\]},;`]|$)/g;

/** Ссылки на PR из текста полного вердикта (дедуп, порядок первого появления). */
export function extractPrLinks(body: string): TestUserPrLink[] {
  const links: TestUserPrLink[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(PR_URL_PATTERN)) {
    const url = match[0];
    if (seen.has(url)) continue;
    try {
      const parsed = new URL(url);
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length !== 4 || parts[2] !== 'pull' || !/^\d+$/.test(parts[3]!)) continue;
      seen.add(url);
      links.push({ url, number: Number(parts[3]) });
    } catch {
      continue;
    }
    if (links.length >= 3) break;
  }
  return links;
}

/** Краткая причина неуспешного прогона по conclusion; null — прогон в порядке/идёт. */
export function runFailureReason(run: Pick<RunRecord, 'status' | 'conclusion'>): string | null {
  switch (run.conclusion) {
    case 'failure':
      return 'Прогон завершился с ошибкой.';
    case 'timed_out':
      return 'Прогон превысил тайм-аут.';
    case 'startup_failure':
      return 'Прогон не стартовал (startup failure).';
    case 'cancelled':
      return 'Прогон отменён.';
    case null:
    case 'success':
      return null;
    default:
      return `Прогон завершён: ${run.conclusion}.`;
  }
}

function mapRun(run: RunRecord): TestUserRunEntry {
  return {
    id: run.id,
    runNumber: run.runNumber,
    status: run.status,
    conclusion: run.conclusion,
    htmlUrl: run.htmlUrl,
    createdAt: run.createdAt,
    failureReason: runFailureReason(run),
  };
}

/**
 * Загрузка результатов test-user: сводки дневника + последние прогоны
 * `work / test-user` + обогащение вердиктов из учредительных issue.
 * Ошибка одного источника — warning; ошибка обоих — ok:false.
 */
export async function loadTestUserResults(
  accessToken: string | null,
  options: TestUserRequestOptions = {},
): Promise<TestUserLoadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { signal } = options;
  const warnings: string[] = [];

  let diaryComments: unknown[] | null = null;
  let diaryError: string | null = null;
  try {
    diaryComments = await fetchAllComments(accessToken, TEST_USER_REPO, TEST_USER_DIARY_ISSUE_NUMBER, DIARY_MAX_PAGES, fetchImpl, signal);
  } catch (cause) {
    throwIfAborted(signal, cause);
    diaryError = asMessage(cause);
    warnings.push(`Сводки test-user из дневника #${TEST_USER_DIARY_ISSUE_NUMBER} не загрузились: ${diaryError}`);
  }

  let runs: TestUserRunEntry[] | null = null;
  let runsError: string | null = null;
  let workflowRunsUrl: string | null = null;
  try {
    const catalog = await loadWorkflowCatalog(accessToken, { fetchImpl, signal });
    const workflow = catalog.workflows.find((item) => item.key === 'testUser') ?? null;
    if (workflow === null) {
      runsError = 'workflow «work / test-user» не найден в каталоге workflow.';
      warnings.push(`Прогоны test-user недоступны: ${runsError}`);
    } else {
      workflowRunsUrl =
        workflow.path !== ''
          ? `https://github.com/${workflow.repo}/actions/workflows/${workflow.path.split('/').pop()}`
          : `https://github.com/${workflow.repo}/actions`;
      const payload = await requestJson(
        `${GITHUB_API_URL}/repos/${workflow.repo}/actions/workflows/${workflow.workflowId}/runs?per_page=${RUNS_PAGE_SIZE}`,
        accessToken,
        fetchImpl,
        signal,
      );
      if (!isRecord(payload) || !Array.isArray(payload.workflow_runs)) {
        throw new Error('GitHub runs response must contain workflow_runs array');
      }
      const mapped: TestUserRunEntry[] = [];
      for (const item of payload.workflow_runs) {
        const run = mapWorkflowRun(item, workflow.repo);
        if (run !== null) mapped.push(mapRun(run));
      }
      runs = mapped
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id - left.id)
        .slice(0, TEST_USER_RUNS_LIMIT);
    }
  } catch (cause) {
    throwIfAborted(signal, cause);
    runsError = asMessage(cause);
    warnings.push(`Прогоны work / test-user не загрузились: ${runsError}`);
  }

  if (diaryComments === null && runs === null) {
    return {
      ok: false,
      message:
        `Не удалось загрузить результаты test-user. Сводки дневника: ${diaryError ?? 'недоступны'}; ` +
        `прогоны workflow: ${runsError ?? 'недоступны'}. Попробуйте «Повторить».`,
    };
  }

  let verdicts: TestUserVerdictEntry[] = [];
  if (diaryComments !== null) {
    verdicts = diaryComments
      .map(mapDiaryVerdict)
      .filter((entry): entry is TestUserVerdictEntry => entry !== null)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, TEST_USER_VERDICT_LIMIT);
  }

  if (verdicts.length > 0) {
    const enriched = await enrichVerdicts(accessToken, verdicts, fetchImpl, signal);
    if (enriched.failed) {
      warnings.push('Полные вердикты из учредительных issue не загрузились: показаны сводки дневника.');
    }
  }

  return {
    ok: true,
    verdicts,
    runs: runs ?? [],
    workflowRunsUrl,
    warnings,
    diaryUnavailable: diaryComments === null,
    runsUnavailable: runs === null,
  };
}

async function enrichVerdicts(
  accessToken: string | null,
  verdicts: TestUserVerdictEntry[],
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<{ failed: boolean }> {
  const byIssue = new Map<string, TestUserVerdictEntry[]>();
  for (const entry of verdicts) {
    if (entry.issueRepo === null || entry.issueNumber === null) continue;
    const key = `${entry.issueRepo}#${entry.issueNumber}`;
    byIssue.set(key, [...(byIssue.get(key) ?? []), entry]);
  }
  let failed = false;
  for (const entries of byIssue.values()) {
    const repo = entries[0]!.issueRepo!;
    const numberText = String(entries[0]!.issueNumber!);
    try {
      const comments = await fetchAllComments(accessToken, repo, Number(numberText), ISSUE_MAX_PAGES, fetchImpl, signal);
      let latestBody: string | null = null;
      for (const comment of comments) {
        if (isRecord(comment) && typeof comment.body === 'string' && comment.body.includes(TEST_USER_VERDICT_COMMENT_MARKER)) {
          latestBody = comment.body;
        }
      }
      if (latestBody !== null) {
        // Причина/PR — только самой свежей сводке этого issue: старые сводки
        // того же issue не должны выглядеть так, будто описываются последним
        // полным вердиктом.
        let freshest = entries[0]!;
        for (const entry of entries) {
          const entryTime = Date.parse(entry.createdAt);
          const freshestTime = Date.parse(freshest.createdAt);
          if (Number.isFinite(entryTime) && (!Number.isFinite(freshestTime) || entryTime > freshestTime)) {
            freshest = entry;
          }
        }
        freshest.reason = extractVerdictReason(latestBody);
        freshest.prLinks = extractPrLinks(latestBody);
      }
    } catch (cause) {
      throwIfAborted(signal, cause);
      failed = true;
    }
  }
  return { failed };
}

/** Последняя страница из Link-заголовка GitHub (`rel="last"`); null — нет/не распарсился. */
export function parseLastPageFromLinkHeader(linkHeader: string | null): number | null {
  if (linkHeader === null || linkHeader === '') return null;
  for (const segment of linkHeader.split(',')) {
    if (!/;\s*rel="last"/.test(segment)) continue;
    const urlMatch = /<([^>]+)>/.exec(segment);
    if (urlMatch === null) continue;
    try {
      const page = Number(new URL(urlMatch[1]!).searchParams.get('page'));
      if (Number.isInteger(page) && page > 0) return page;
    } catch {
      continue;
    }
  }
  return null;
}

function dedupeComments(comments: unknown[]): unknown[] {
  const seen = new Set<string>();
  const result: unknown[] = [];
  for (const comment of comments) {
    const id = isRecord(comment) ? comment.id : undefined;
    if (typeof id === 'number' || typeof id === 'string') {
      const key = String(id);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(comment);
  }
  return result;
}

/**
 * Комментарии issue с конца: сначала страница 1 (full-page → нужен хвост),
 * последняя страница — по Link (`rel="last"`), а если заголовка нет — по
 * `comments` из карточки issue. Читаются только последние maxPages страниц:
 * дневник #15 давно перевалил за 1000 комментариев, и чтение с начала
 * теряло бы свежие сводки. Порядок — хронологический по страницам,
 * дубли по id (дрейф пагинации/перекрытие страниц) отсекаются.
 * Ошибка пробы `comments` не роняет загрузку — fallback на последовательное
 * чтение с первой страницы в пределах maxPages.
 */
async function fetchAllComments(
  accessToken: string | null,
  repo: string,
  issueNumber: number,
  maxPages: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown[]> {
  const fetchPage = async (page: number): Promise<{ items: unknown[]; link: string | null }> => {
    const { payload, link } = await requestJsonWithLink(
      `${GITHUB_API_URL}/repos/${repo}/issues/${issueNumber}/comments?per_page=${COMMENTS_PAGE_SIZE}&page=${page}`,
      accessToken,
      fetchImpl,
      signal,
    );
    if (!Array.isArray(payload)) throw new Error('GitHub comments response must be an array');
    return { items: payload, link };
  };

  const first = await fetchPage(1);
  if (first.items.length < COMMENTS_PAGE_SIZE) return dedupeComments(first.items);

  let lastPage = parseLastPageFromLinkHeader(first.link);
  if (lastPage === null) {
    const total = await probeIssueCommentCount(accessToken, repo, issueNumber, fetchImpl, signal);
    if (total !== null) lastPage = Math.ceil(total / COMMENTS_PAGE_SIZE);
  }

  if (lastPage === null || lastPage <= 1) {
    const all = [...first.items];
    for (let page = 2; page <= maxPages; page += 1) {
      const { items } = await fetchPage(page);
      all.push(...items);
      if (items.length < COMMENTS_PAGE_SIZE) break;
    }
    return dedupeComments(all);
  }

  const startPage = Math.max(1, lastPage - maxPages + 1);
  const all: unknown[] = startPage === 1 ? [...first.items] : [];
  for (let page = Math.max(2, startPage); page <= lastPage; page += 1) {
    const { items } = await fetchPage(page);
    all.push(...items);
    if (items.length < COMMENTS_PAGE_SIZE) break;
  }
  return dedupeComments(all);
}

/** Число комментариев из карточки issue; null при любой недоступности пробы. */
async function probeIssueCommentCount(
  accessToken: string | null,
  repo: string,
  issueNumber: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<number | null> {
  try {
    const payload = await requestJson(
      `${GITHUB_API_URL}/repos/${repo}/issues/${issueNumber}`,
      accessToken,
      fetchImpl,
      signal,
    );
    if (!isRecord(payload)) return null;
    const count = payload.comments;
    return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : null;
  } catch (cause) {
    throwIfAborted(signal, cause);
    return null;
  }
}

async function requestJson(
  url: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  return (await requestJsonWithLink(url, accessToken, fetchImpl, signal)).payload;
}

async function requestJsonWithLink(
  url: string,
  accessToken: string | null,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<{ payload: unknown; link: string | null }> {
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        ...(accessToken !== null ? { Authorization: `Bearer ${accessToken}` } : {}),
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal,
    });
  } catch (cause) {
    if (signal?.aborted || (cause instanceof Error && cause.name === 'AbortError')) throw cause;
    throw new Error('GitHub API недоступен. Проверьте соединение и попробуйте ещё раз.');
  }
  if (!response.ok) throw new Error(getStatusMessage(response.status));
  const link = response.headers?.get?.('link') ?? response.headers?.get?.('Link') ?? null;
  const text = await safeText(response);
  try {
    return { payload: JSON.parse(text) as unknown, link };
  } catch {
    throw new Error('GitHub вернул некорректный JSON.');
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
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
