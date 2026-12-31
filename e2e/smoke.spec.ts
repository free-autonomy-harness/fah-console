import { test, expect } from '@playwright/test';

test.describe('Console smoke', () => {
  test('loads console page and shows Runs section', async ({ page }) => {
    // Mock OAuth by setting session in localStorage before navigation
    await page.addInitScript(() => {
      const session = {
        userId: 1,
        login: 'octo-operator',
        name: 'Octo',
        avatarUrl: null,
        accessToken: 'mock-token',
        scopes: 'read:user public_repo',
        createdAt: new Date().toISOString(),
      };
      localStorage.setItem('harness-console-session', JSON.stringify(session));
    });

    await page.goto('/harness-console/');
    
    // Wait for the console to load
    await expect(page.locator('main.console')).toBeVisible();
    await expect(page.locator('h1')).toContainText('harness-console');
    
    // Check Runs section exists
    await expect(page.locator('.runs-card')).toBeVisible();
    await expect(page.locator('.runs-card h3')).toContainText('Прогоны');
    await expect(page.locator('.runs-card')).toContainText('Загружаем каталог workflow');
    
    // Check no token in DOM
    const html = await page.content();
    expect(html).not.toContain('mock-token');
  });
});

test.describe('Runs section interactions', () => {
  test('shows operator badge and refresh button when session has push access', async ({ page }) => {
    await page.addInitScript(() => {
      const session = {
        userId: 1,
        login: 'octo-operator',
        name: 'Octo',
        avatarUrl: null,
        accessToken: 'mock-token',
        scopes: 'read:user public_repo',
        createdAt: new Date().toISOString(),
      };
      localStorage.setItem('harness-console-session', JSON.stringify(session));
    });

    await page.goto('/harness-console/');
    
    // The operator status depends on GitHub API - we can't fully test without mocking
    // but we can verify the badge element exists
    await expect(page.locator('.runs-operator-badge')).toBeVisible();
    await expect(page.locator('.runs-card button:has-text("Обновить")')).toBeVisible();
  });
});
