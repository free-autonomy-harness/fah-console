import type { DashboardProjectResult } from './dashboard';

/**
 * Состояние дашборда в ConsolePage. Обновление не стирает уже показанные
 * данные: пока грузится новая версия (или если она упала), на экране остаётся
 * последний успешный снимок (stale-while-revalidate), а не пустой экран.
 */
export interface DashboardView {
  projects: DashboardProjectResult[] | null;
  error: string | null;
}

export const initialDashboardView: DashboardView = { projects: null, error: null };

/** Начало обновления: старая ошибка снимается, проекты остаются. */
export function dashboardRefreshStarted(view: DashboardView): DashboardView {
  return { projects: view.projects, error: null };
}

export function dashboardRefreshSucceeded(projects: DashboardProjectResult[]): DashboardView {
  return { projects, error: null };
}

/**
 * Ошибка обновления: stale-данные сохраняются; пустой экран остаётся пустым
 * (пустой массив), чтобы UI показал ошибку без вечного «загружаем…».
 */
export function dashboardRefreshFailed(view: DashboardView, message: string): DashboardView {
  return { projects: view.projects ?? [], error: message };
}
