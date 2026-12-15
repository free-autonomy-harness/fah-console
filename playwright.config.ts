import { defineConfig } from '@playwright/test';

// Путь к Chromium можно переопределить переменной окружения: в CI и у
// внешнего verifier-а Playwright использует свой установленный браузер,
// локально — уже скачанный системный. Типы @types/node в проекте нет,
// поэтому env читается без import.meta/process.env.
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const executablePath = env?.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

const PORT = 4173;
// vite preview слушает localhost (может резолвиться в ::1), 127.0.0.1 не подходит.
const BASE_URL = `http://localhost:${PORT}/fah-console/`;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.browser.e2e.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: BASE_URL,
    launchOptions: {
      ...(executablePath === undefined ? {} : { executablePath }),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
  },
  webServer: {
    command: `npm run build && npm run preview -- --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
