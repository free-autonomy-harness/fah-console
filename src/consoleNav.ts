/**
 * Стартовый выбор основного сценария (P6.5).
 *
 * Первый экран консоли — короткий список однозначных действий: оператор
 * за несколько секунд выбирает сценарий, а редкие функции (runbook и
 * ручной чек-лист) уходят в отдельный раздел «Оператору» ниже и не
 * конкурируют с основным маршрутом. Элементы выбора рендерятся обычным
 * `<input type="radio">` в `<label>`: нативная клавиатура (стрелки),
 * focus и клик по всей карточке работают без самодельного JS.
 */

export type ConsoleSectionId =
  | 'overview'
  | 'create-repository'
  | 'keys'
  | 'runs'
  | 'test-user-results';

export interface ConsoleNavItem {
  id: ConsoleSectionId;
  /** Однозначное название действия на стартовом экране. */
  label: string;
  /** Короткое пояснение, что произойдёт после выбора. */
  description: string;
  /** DOM id якоря раздела на странице консоли. */
  anchorId: string;
}

/** Основные сценарии в порядке стартового экрана (P6.5, требование владельца). */
export const MAIN_NAV_ITEMS: readonly ConsoleNavItem[] = [
  {
    id: 'overview',
    label: 'Обзор',
    description: 'Проекты и задачи FAH: последние выполненные задачи и карточки проектов.',
    anchorId: 'section-overview',
  },
  {
    id: 'create-repository',
    label: 'Создать репозиторий',
    description: 'Отправить задачу харнесу: форма создания репозитория в fah-core.',
    anchorId: 'section-create-repository',
  },
  {
    id: 'keys',
    label: 'Ключи провайдера',
    description: 'Слоты секретов провайдера (раздел виден оператору с admin-доступом).',
    anchorId: 'section-keys',
  },
  {
    id: 'runs',
    label: 'Прогоны',
    description: 'История harness-workflow и ручные запуски, отмена, retry.',
    anchorId: 'section-runs',
  },
  {
    id: 'test-user-results',
    label: 'Результаты test-user',
    description: 'Последние ежедневные вердикты по живым проектам и прогоны test-user.',
    anchorId: 'section-test-user-results',
  },
];

/** Якорь отдельного операторского раздела (вне радиогруппы основных действий). */
export const OPERATOR_SECTION_ANCHOR_ID = 'section-operator';

export function navItemById(id: ConsoleSectionId): ConsoleNavItem {
  const item = MAIN_NAV_ITEMS.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`unknown console section: ${id}`);
  return item;
}
