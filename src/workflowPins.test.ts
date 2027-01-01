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

function extractJobs(text: string): Array<{ name: string; lines: string[] }> {
  const lines = text.split(/\r?\n/);
  const jobsIdx = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobsIdx === -1) return [];

  const jobs: Array<{ name: string; lines: string[] }> = [];
  let current: { name: string; lines: string[] } | null = null;

  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line) && !line.startsWith('#')) break;
    const jobMatch = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (jobMatch?.[1] !== undefined) {
      if (current) jobs.push(current);
      current = { name: jobMatch[1], lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) jobs.push(current);
  return jobs;
}

function extractRunBodies(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const bodies: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(lines[i]!);
    if (!match) continue;
    const baseIndent = match[1]!.length;
    const inline = match[2]!.trim();
    if (inline && inline !== '|' && inline !== '|-' && inline !== '>' && inline !== '>-') {
      bodies.push(inline);
      continue;
    }
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (next.trim() === '') {
        block.push('');
        continue;
      }
      const indent = /^(\s*)/.exec(next)![1]!.length;
      if (indent <= baseIndent) break;
      block.push(next);
    }
    bodies.push(block.join('\n'));
  }
  return bodies;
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

  it('каждый job задаёт timeout-minutes', () => {
    const missing: string[] = [];
    for (const file of files) {
      const jobs = extractJobs(file.text);
      expect(jobs.length, `в ${file.name} нет ни одного job`).toBeGreaterThan(0);
      for (const job of jobs) {
        const hasTimeout = job.lines.some((line) => /^    timeout-minutes:\s*\d+/.test(line));
        if (!hasTimeout) missing.push(`${file.name}:${job.name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('заданы минимальные permissions и нет write-all/read-all', () => {
    for (const file of files) {
      expect(file.text).toMatch(/^permissions:/m);
      expect(file.text).not.toMatch(/permissions:\s*(?:write-all|read-all)\b/);
    }
  });

  it('нет интерполяции ${{ ... }} в run: и нет toJSON(secrets)', () => {
    for (const file of files) {
      expect(file.text).not.toMatch(/toJSON\s*\(\s*secrets\b/i);
      const bodies = extractRunBodies(file.text);
      expect(bodies.length, `в ${file.name} нет ни одного run:`).toBeGreaterThan(0);
      for (const body of bodies) {
        expect(body, `выражение в run: внутри ${file.name}`).not.toMatch(/\$\{\{/);
      }
    }
  });
});
