import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoginPage } from './components/LoginPage';

/**
 * Страница входа без настроенного OAuth-приложения (окружение vitest — node,
 * localStorage падает обратно в память, поэтому конфигурации нет): кнопка
 * видна, но неактивна, форма настройки раскрыта, видна инструкция.
 */
describe('LoginPage без конфигурации', () => {
  const html = renderToStaticMarkup(<LoginPage />);

  it('показывает кнопку входа через GitHub в неактивном состоянии', () => {
    expect(html).toContain('Войти через GitHub');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>\s*Войти через GitHub/);
  });

  it('раскрывает форму настройки с полями client_id и обменного endpoint', () => {
    expect(html).toContain('Настройка OAuth-приложения');
    expect(html).toContain('GitHub client_id');
    expect(html).toContain('Адрес обменного endpoint');
  });

  it('не содержит секретов и честно объясняет роль client_secret', () => {
    expect(html).not.toMatch(/client_secret[^ <]*[A-Za-z0-9_-]{20,}/);
    expect(html).toContain('Client secret');
  });
});
