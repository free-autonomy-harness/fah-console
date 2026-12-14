import { describe, expect, it } from 'vitest';
import type { DashboardProjectResult } from './dashboard';
import {
  dashboardRefreshFailed,
  dashboardRefreshStarted,
  dashboardRefreshSucceeded,
  initialDashboardView,
} from './dashboardView';

function project(alias: string): DashboardProjectResult {
  return { alias, project: null, manifestError: null, issuesError: null, tasks: [] };
}

describe('dashboard view (stale-while-revalidate)', () => {
  it('старт обновления не стирает уже показанные проекты', () => {
    const loaded = dashboardRefreshSucceeded([project('core'), project('console')]);
    expect(dashboardRefreshStarted(loaded)).toEqual({
      projects: [project('core'), project('console')],
      error: null,
    });
    expect(dashboardRefreshStarted(initialDashboardView)).toEqual(initialDashboardView);
  });

  it('ошибка обновления сохраняет stale-данные и показывает причину', () => {
    const loaded = dashboardRefreshSucceeded([project('core')]);
    const failed = dashboardRefreshFailed(loaded, 'GitHub API недоступен');
    expect(failed.projects).toEqual([project('core')]);
    expect(failed.error).toBe('GitHub API недоступен');
  });

  it('ошибка до первой загрузки оставляет пустой экран, а не вечное «загружаем…»', () => {
    const failed = dashboardRefreshFailed(initialDashboardView, 'boom');
    expect(failed.projects).toEqual([]);
    expect(failed.error).toBe('boom');
  });

  it('успех заменяет данные и снимает ошибку', () => {
    const failed = dashboardRefreshFailed(initialDashboardView, 'boom');
    const ok = dashboardRefreshSucceeded([project('fain')]);
    expect(ok).toEqual({ projects: [project('fain')], error: null });
    expect(dashboardRefreshStarted(failed).error).toBeNull();
  });
});
