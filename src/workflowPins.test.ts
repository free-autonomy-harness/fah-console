import { describe, expect, it } from 'vitest';
// @ts-expect-error: @types/node в репо нет; тест выполняется в node-окружении vitest.
import { readdirSync, readFileSync } from 'node:fs';

// Supply-chain guard: GitHub Actions в .github/workflows должны быть запинены
// на полный 40-hex commit SHA, а не на плавающий тег/ветку (@v4, @main).
// Тег можно переписать незаметно; SHA — нет.
const WORKFLOWS_DIR = new URL('../.github/workflows/', import.meta.url);
const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/;

function workflowFiles(): Array<{ name: string; text: string }> {
  const names = (readdirSync(WORKFLOWS_DIR) as string[])
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  return names.map((name) => ({
    name,
    text: readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8'),
  }));
}

function usesRefs(text: string): string[] {
  const refs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/.exec(line);
    if (match?.[1] !== undefined) {
      refs.push(match[1].replace(/^['"]|['"]$/g, ''));
    }
  }
  return refs;
}

describe('GitHub Actions workflows: uses: запинены на 40-hex SHA', () => {
  const files = workflowFiles();

  it('находит оба workflow (ci.yml и deploy.yml)', () => {
    expect(files.map((file) => file.name)).toEqual(['ci.yml', 'deploy.yml']);
  });

  it('каждый uses: — owner/repo@<40 hex lowercase>, без плавающих тегов и локальных путей', () => {
    const violations: string[] = [];
    for (const file of files) {
      const refs = usesRefs(file.text);
      expect(refs.length, `в ${file.name} нет ни одного uses:`).toBeGreaterThan(0);
      for (const ref of refs) {
        if (!PINNED_USES.test(ref)) violations.push(`${file.name}: ${ref}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('uses: не содержат ссылок на теги/ветки через @v', () => {
    for (const file of files) {
      for (const ref of usesRefs(file.text)) {
        expect(ref).not.toMatch(/@v\d/);
        expect(ref).not.toMatch(/@main$/);
      }
    }
  });
});
