import { describe, expect, it } from 'vitest';
// @ts-expect-error: @types/node в репо нет; тест выполняется в node-окружении vitest.
import { readFileSync } from 'node:fs';

const spaceCss = readFileSync(new URL('./space.css', import.meta.url), 'utf8');
const stylesCss = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

function variableDefinition(name: string): string {
  const match = spaceCss.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  return match?.[1]?.trim() ?? '';
}

describe('space.css: переменные section-menu', () => {
  it('определяет --surface/--border/--accent, которые использует styles.css', () => {
    // Панель разделов красится через var(--surface, #fff): если переменная
    // не определена в тёмном слое, срабатывает белый fallback — а текст
    // на панели при этом почти белый (--page-text), список нечитаем.
    expect(variableDefinition('--surface')).toBe('var(--panel-surface)');
    expect(variableDefinition('--border')).not.toBe('');
    expect(variableDefinition('--accent')).toBe('var(--space-mint)');
  });

  it('панель разделов в styles.css действительно использует --surface', () => {
    const panel = stylesCss.match(/\.section-menu-panel\s*\{[^}]*\}/)?.[0] ?? '';
    expect(panel).toContain('background: var(--surface');
  });
});
