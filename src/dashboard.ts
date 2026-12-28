import { REPO_SLUG_PATTERN } from './repoSlug';

/**
 * Сайт хроники FAH по умолчанию: используется, когда target-манифест не
 * задаёт собственный `chronicle_url`. Репозиторий хроники переименован в
 * `fah-chronicle` — старый адрес `harness-chronicle` больше не существует.
 */
export const CHRONICLE_URL = 'https://free-autonomy-harness.github.io/fah-chronicle/';

/**
 * Список target-алиасов не хардкодится: он читается из листинга каталога
 * `targets/` в fah-core (contents API), поэтому новые leaf-проекты
 * появляются в дашборде без правки кода консоли.
 */
export type ProjectAlias = string;
export type TaskState = 'task' | 'active' | 'done' | 'failed' | 'needs-approval' | 'closed';

export interface TargetProject {
  alias: string;
  name: string;
  repo: string;
  liveUrl: string | null;
  chronicleUrl: string;
}

export interface DashboardTask {
  projectAlias: string;
  number: number;
  title: string;
  state: TaskState;
  issueUrl: string;
  prUrl: string | null;
  prNumber: number | null;
  updatedAt: string;
  closedAt: string | null;
  summary: string | null;
  detailsError: string | null;
}

export interface DashboardProjectResult {
  alias: ProjectAlias;
  project: TargetProject | null;
  manifestError: string | null;
  issuesError: string | null;
  tasks: DashboardTask[];
}

export interface TaskDetails {
  summary: string | null;
  prUrl: string | null;
  prNumber: number | null;
}

export function repositoryUrl(repo: string): string {
  return `https://github.com/${repo}`;
}

/** Узкий parser только для полей target-манифеста; выполнения YAML здесь нет. */
export function parseTargetManifest(source: string, expectedAlias?: string): TargetProject {
  const values = new Map<string, string>();
  let section = '';

  for (const rawLine of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*\t/.test(rawLine)) throw new Error('tabs are not supported in target manifests');
    const line = stripYamlComment(rawLine).trimEnd();
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (content === '---' || content === '...') continue;

    if (indent === 0) {
      const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(content);
      if (match === null) throw new Error('invalid top-level YAML entry');
      const key = match[1];
      const rawValue = match[2]?.trim() ?? '';
      section = rawValue === '' ? key : '';
      if (rawValue !== '') values.set(key, parseYamlScalar(rawValue));
      continue;
    }

    if (section === 'deployment') {
      const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(content);
      if (match !== null && match[1] === 'url' && (match[2]?.trim() ?? '') !== '') {
        values.set('deployment.url', parseYamlScalar(match[2]!.trim()));
      }
    }
  }

  const alias = requiredValue(values, 'alias');
  if (expectedAlias !== undefined && alias !== expectedAlias) {
    throw new Error(`target alias does not match ${expectedAlias}`);
  }
  const repo = requiredValue(values, 'repo');
  if (!REPO_SLUG_PATTERN.test(repo)) {
    throw new Error('target repo must have owner/name form');
  }
  const name = optionalValue(values, 'name') ?? alias;
  const liveUrl = optionalHttpsUrl(
    optionalValue(values, 'deployment.url') ?? optionalValue(values, 'live_url'),
    'deployment.url',
  );
  const chronicleUrl =
    optionalHttpsUrl(optionalValue(values, 'chronicle_url'), 'chronicle_url') ?? CHRONICLE_URL;
  return { alias, name, repo, liveUrl, chronicleUrl };
}

function stripYamlComment(line: string): string {
  let quote: 'single' | 'double' | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "'" && quote !== 'double') {
      if (quote === 'single') {
        if (line[index + 1] === "'") {
          index += 1;
        } else {
          quote = null;
        }
      } else if (startsYamlScalar(line, index)) {
        quote = 'single';
      }
    } else if (char === '"' && quote !== 'single' && line[index - 1] !== '\\') {
      if (quote === 'double') {
        quote = null;
      } else if (startsYamlScalar(line, index)) {
        quote = 'double';
      }
    } else if (char === '#' && quote === null && (index === 0 || /\s/.test(line[index - 1]!))) {
      return line.slice(0, index);
    }
  }
  if (quote !== null) throw new Error('unterminated quoted YAML scalar');
  return line;
}

/**
 * Кавычка в YAML открывает scalar только в его начале (`key: 'v'`, `- 'v'`),
 * а не в середине plain-scalar: апостроф в `it's` — обычный символ, не кавычка.
 */
function startsYamlScalar(line: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(line[cursor]!)) cursor -= 1;
  if (cursor < 0) return true;
  return line[cursor] === ':' || line[cursor] === '-';
}

function parseYamlScalar(raw: string): string {
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"')) throw new Error('unterminated double-quoted YAML scalar');
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'string') throw new Error('YAML scalar must be a string');
      return parsed;
    } catch {
      throw new Error('invalid double-quoted YAML scalar');
    }
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'")) throw new Error('unterminated single-quoted YAML scalar');
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  // Flow-коллекции не поддерживаются: отклоняем только скобки в НАЧАЛЕ
  // plain-scalar (`{url: ...}` / `[a, b]`), а не внутри текста или URL.
  if (raw.startsWith('[') || raw.startsWith('{')) {
    throw new Error('structured inline YAML values are not supported');
  }
  return raw.trim();
}

function requiredValue(values: Map<string, string>, key: string): string {
  const value = optionalValue(values, key);
  if (value === undefined) throw new Error(`target manifest is missing ${key}`);
  return value;
}

function optionalValue(values: Map<string, string>, key: string): string | undefined {
  const value = values.get(key)?.trim();
  return value === '' || value === undefined ? undefined : value;
}

function optionalHttpsUrl(value: string | undefined, field: string): string | null {
  if (value === undefined) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be an HTTPS URL`);
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new Error(`${field} must be an HTTPS URL`);
  }
  return url.toString();
}

/** Отображает один mixed /issues payload в задачи только указанного target. */
export function mapIssuesForProject(payload: unknown, alias: string): DashboardTask[] {
  if (!Array.isArray(payload)) throw new Error('GitHub issues response must be an array');
  const tasks = new Map<number, DashboardTask>();
  for (const item of payload) {
    const task = mapIssue(item, alias);
    if (task !== null) tasks.set(task.number, task);
  }
  return [...tasks.values()].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.number - left.number,
  );
}

function mapIssue(item: unknown, alias: string): DashboardTask | null {
  if (!isRecord(item) || 'pull_request' in item) return null;
  const labels = issueLabels(item.labels);
  if (!labels.has(`target:${alias.toLowerCase()}`)) return null;
  const number = item.number;
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const issueState = item.state;
  const updatedAt = item.updated_at;
  if (
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    number <= 0 ||
    title === '' ||
    (issueState !== 'open' && issueState !== 'closed') ||
    typeof updatedAt !== 'string' ||
    !isValidDate(updatedAt)
  ) {
    return null;
  }
  const issueUrl = parseIssueUrl(item.html_url, number as number);
  if (issueUrl === null) return null;
  const closedAt =
    typeof item.closed_at === 'string' && isValidDate(item.closed_at) ? item.closed_at : null;
  return {
    projectAlias: alias,
    number: number as number,
    title,
    state: taskState(labels, issueState),
    issueUrl,
    prUrl: null,
    prNumber: null,
    updatedAt,
    closedAt,
    summary: null,
    detailsError: null,
  };
}

export function taskState(labels: ReadonlySet<string>, issueState: 'open' | 'closed'): TaskState {
  if (labels.has('harness:done')) return 'done';
  if (labels.has('harness:needs-approval')) return 'needs-approval';
  if (labels.has('harness:failed') || labels.has('harness:blocked')) return 'failed';
  if (labels.has('harness:active') || labels.has('harness:continue')) return 'active';
  // Закрытый issue без harness-лейбла не доказывает успех: задачу могли
  // закрыть вручную или как дубль. Это нейтральное 'closed', а не done.
  if (issueState === 'closed') return 'closed';
  return 'task';
}

function issueLabels(payload: unknown): Set<string> {
  const labels = new Set<string>();
  if (!Array.isArray(payload)) return labels;
  for (const label of payload) {
    if (typeof label === 'string') {
      labels.add(label.toLowerCase());
    } else if (isRecord(label) && typeof label.name === 'string') {
      labels.add(label.name.toLowerCase());
    }
  }
  return labels;
}

/**
 * Валидация html_url из ответа GitHub: только https://github.com без userinfo
 * и без нестандартного порта (после #60 hostname проверялся без port, и
 * `https://github.com:8443/...` проходил — как isDeviceVerificationUrl), ровно
 * /{owner}/{repo}/issues/{number}, номер совпадает. Общий фильтр для любого
 * issue-URL, попадающего в <a href> (defense-in-depth от подмены тела).
 */
export function parseIssueUrl(value: unknown, number: number): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const path = url.pathname.split('/').filter(Boolean);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'github.com' ||
      url.port !== '' ||
      url.username !== '' ||
      url.password !== '' ||
      path.length !== 4 ||
      path[2] !== 'issues' ||
      path[3] !== String(number)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** Логин бота harness по умолчанию (HARNESS_BOT_LOGIN в fah-core). */
export const HARNESS_BOT_LOGIN = 'free-autonomy-harness-bot[bot]';

export const HARNESS_STATE_MARKER = '<!-- harness-state v1 -->';

/**
 * Единый trust-предикат для комментария харнеса. Комментарий бота harness
 * доверенный; комментарий с известным чужим автором — нет, даже если в теле
 * есть `<!-- harness-state v1 -->` (маркер не является аутентификацией).
 * Если author отсутствует (user/login нет в legacy-фикстуре/ответе без user) —
 * доверенным считается только комментарий с state-маркером: ни итог, ни
 * PR-ссылка из комментария без автора и без маркера не принимаются (#12).
 */
function isTrustedHarnessComment(author: string | null, body: string): boolean {
  if (author === HARNESS_BOT_LOGIN) return true;
  if (author === null) return body.includes(HARNESS_STATE_MARKER);
  return false;
}

/** Извлекает итог и PR из state/progress-комментариев harness. */
export function extractTaskDetails(payload: unknown): TaskDetails {
  if (!Array.isArray(payload)) throw new Error('GitHub comments response must be an array');
  let summary: string | null = null;
  let prUrl: string | null = null;
  let prNumber: number | null = null;

  for (const comment of payload) {
    if (!isRecord(comment) || typeof comment.body !== 'string') continue;
    const body = comment.body;
    const author =
      isRecord(comment.user) && typeof comment.user.login === 'string'
        ? comment.user.login
        : null;
    if (!isTrustedHarnessComment(author, body)) continue;
    for (const match of body.matchAll(PR_URL_PATTERN)) {
      const parsed = parsePrUrl(match[0]);
      if (parsed !== null) {
        prUrl = parsed.url;
        prNumber = parsed.number;
      }
    }
    const stateSummary = stateCommentSummary(body, author);
    if (stateSummary !== null) summary = stateSummary;
  }
  return { summary, prUrl, prNumber };
}

const PR_URL_PATTERN =
  /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?=[\s)\]},;.!?»"']|$)/g;

/**
 * Итог задачи harness пишет в state-комментарий: `<!-- harness-state v1 -->`
 * с JSON-блоком (`summary`) либо строкой `Сделано: ...` (см. scripts/common.py
 * fah-core). Доверенный state-комментарий — от бота harness; при отсутствии
 * автора (legacy-фикстуры/ответ без user) — только с маркером, как раньше.
 * Обычный комментарий пользователя с маркером или строкой «Сделано:» не
 * подменяет итог. Поздние комментарии перезаписывают ранние.
 */
function stateCommentSummary(body: string, author: string | null): string | null {
  if (!isTrustedHarnessComment(author, body)) return null;
  const fromJson = stateJsonSummary(body);
  if (fromJson !== null) return fromJson;
  for (const rawLine of body.split(/\r?\n/)) {
    const match = /^Сделано:\s*(.+)$/.exec(rawLine.trim());
    if (match !== null) {
      const value = match[1]!.trim();
      if (value !== '') return value;
    }
  }
  return null;
}

function stateJsonSummary(body: string): string | null {
  const marker = HARNESS_STATE_MARKER;
  const markerAt = body.indexOf(marker);
  if (markerAt < 0) return null;
  const rest = body.slice(markerAt + marker.length);
  const fence = /^\s*```[^\n]*\n([\s\S]*?)```/.exec(rest);
  if (fence === null) return null;
  try {
    const parsed: unknown = JSON.parse(fence[1]!);
    if (
      isRecord(parsed) &&
      typeof parsed.summary === 'string' &&
      parsed.summary.trim() !== ''
    ) {
      return parsed.summary.trim();
    }
  } catch {
    // malformed state JSON — fallback на строку «Сделано:» ниже не нужен,
    // но и ошибкой загрузки это быть не должно.
  }
  return null;
}

function parsePrUrl(value: string): { url: string; number: number } | null {
  try {
    const url = new URL(value);
    const path = url.pathname.split('/').filter(Boolean);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'github.com' ||
      path.length !== 4 ||
      path[2] !== 'pull' ||
      !/^\d+$/.test(path[3]!)
    ) {
      return null;
    }
    return { url: value, number: Number(path[3]) };
  } catch {
    return null;
  }
}

export function latestCompletedTasks(
  projects: readonly DashboardProjectResult[],
  limit = 5,
): DashboardTask[] {
  return projects
    .flatMap((project) => project.tasks)
    .filter((task) => task.state === 'done')
    .sort((left, right) => {
      const leftDate = Date.parse(left.closedAt ?? left.updatedAt);
      const rightDate = Date.parse(right.closedAt ?? right.updatedAt);
      return (
        rightDate - leftDate ||
        left.projectAlias.localeCompare(right.projectAlias) ||
        right.number - left.number
      );
    })
    .slice(0, Math.max(0, Math.floor(limit)));
}

export function issueCommentCount(payload: unknown, issueNumber: number): number {
  if (!Array.isArray(payload)) return 0;
  for (const issue of payload) {
    if (isRecord(issue) && issue.number === issueNumber && typeof issue.comments === 'number') {
      return Math.max(0, Math.floor(issue.comments));
    }
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDate(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
