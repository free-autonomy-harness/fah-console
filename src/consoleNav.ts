/**
 * Разделы консоли и правое меню (hamburger).
 *
 * Одна страница с прокруткой всех блоков убрана: виден один раздел за раз,
 * переход — кнопкой «☰» справа в шапке. Раздел можно также открыть прямой
 * ссылкой по хэшу (`#issues`, `#config`, …) — ConsolePage читает его при
 * старте и обновляет при выборе.
 */

import type { AccessPolicy, ConsoleCapability } from './access';
import { hasCapability } from './access';

export type ConsoleSectionId =
  | 'home'
  | 'issues'
  | 'test-user'
  | 'benches'
  | 'runs'
  | 'keys'
  | 'config'
  | 'operator';

export interface ConsoleNavItem {
  id: ConsoleSectionId;
  /** Название раздела в меню. */
  label: string;
  /** Что внутри раздела — подпись под кнопкой лендинга/меню. */
  description: string;
}

/** Разделы в порядке меню (главная первой — лендинг о FAH). */
export const SECTION_ITEMS: readonly ConsoleNavItem[] = [
  {
    id: 'home',
    label: 'Главная',
    description: 'О Free Autonomy Harness и быстрый переход к разделам.',
  },
  {
    id: 'issues',
    label: 'Ишью',
    description: 'Проекты и задачи FAH, создание репозитория по задаче.',
  },
  {
    id: 'test-user',
    label: 'Тест-юзер',
    description: 'Ежедневные вердикты test-user и его прогоны.',
  },
  {
    id: 'benches',
    label: 'Бенчи',
    description: 'Результаты Harness2 bench из живых прогонов агента и лаборатории Harness².',
  },
  {
    id: 'runs',
    label: 'Прогоны',
    description: 'История harness-workflow и ручные запуски, отмена, retry.',
  },
  {
    id: 'keys',
    label: 'Ключи провайдера',
    description: 'Слоты секретов провайдера (операторский доступ).',
  },
  {
    id: 'config',
    label: 'Конфиг',
    description: 'Главный конфиг FAH: репозитории, шаблоны ключей и моделей.',
  },
  {
    id: 'operator',
    label: 'Оператору',
    description: 'Runbook и ручные шаги оператора.',
  },
];

/**
 * Какая capability открывает пункт меню; null — публичный раздел.
 * Конфиг виден всем на чтение (значений секретов там нет), правки —
 * только внутри раздела по capability createRepository.
 */
const SECTION_CAPABILITY: Record<ConsoleSectionId, ConsoleCapability | null> = {
  home: null,
  issues: null,
  'test-user': null,
  benches: null,
  runs: null,
  keys: 'manageKeys',
  config: null,
  operator: 'manageKeys',
};

/** Пункты меню, доступные этому режиму доступа. */
export function visibleNavItems(access: AccessPolicy): readonly ConsoleNavItem[] {
  return SECTION_ITEMS.filter((item) => {
    const capability = SECTION_CAPABILITY[item.id];
    return capability === null || hasCapability(access, capability);
  });
}

export function isSectionId(value: string | null | undefined): value is ConsoleSectionId {
  return value !== null && value !== undefined
    && SECTION_ITEMS.some((item) => item.id === value);
}

export function sectionById(id: ConsoleSectionId): ConsoleNavItem {
  const item = SECTION_ITEMS.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`unknown console section: ${id}`);
  return item;
}
