import { isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from './auth/types';
import { keySlotSecretName } from './keyVault';
import type { KeyVaultSnapshot } from './keyVault';

/**
 * Тест без jsdom (тот же паттерн, что KeyVaultPanel.test.tsx): прямой вызов
 * компонента с подменёнными хуками React.
 */
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: () => undefined,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hooks.cursor++;
      if (!(idx in hooks.states)) {
        hooks.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((current: T) => T)) => {
        const prev = hooks.states[idx] as T;
        hooks.states[idx] = typeof next === 'function' ? (next as (current: T) => T)(prev) : next;
      };
      return [hooks.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hooks.refCursor++;
      if (!(idx in hooks.refs)) hooks.refs[idx] = { current: initial };
      return hooks.refs[idx] as { current: T };
    },
  };
});

import { KeyVaultPanel } from './components/KeyVaultPanel';

const SESSION: Session = {
  userId: 42,
  login: 'operator',
  name: 'Operator',
  avatarUrl: null,
  accessToken: 'token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-11T00:00:00.000Z',
};

const SNAPSHOT: KeyVaultSnapshot = {
  isAdmin: true,
  slotCount: 2,
  slotCountRaw: '2',
  slots: [
    {
      slot: 1,
      secretName: keySlotSecretName(1),
      set: true,
      updatedAt: '2026-02-01T10:00:00Z',
      mask: null,
      source: 'repo',
    },
    {
      slot: 2,
      secretName: keySlotSecretName(2),
      set: false,
      updatedAt: null,
      mask: null,
      source: 'repo',
    },
  ],
  extraSecrets: [],
  keySource: 'numbered',
  orgSecretNamesAll: [],
  orgProviderSecretNames: [],
  orgSecretsUnavailable: false,
  effectiveSlots: 2,
};

function seedReady(): void {
  hooks.states = [
    { phase: 'ready', snapshot: SNAPSHOT },
    0,
    null,
    '',
    '',
    { phase: 'idle' },
    false,
    null,
  ];
  hooks.refs = [{ current: { value: '' } }];
  hooks.cursor = 0;
  hooks.refCursor = 0;
}

function renderPanel(): ReactElement | null {
  hooks.cursor = 0;
  hooks.refCursor = 0;
  return KeyVaultPanel({ session: SESSION, onOperatorReauth: () => undefined });
}

interface ButtonInfo {
  label: string;
  onClick?: () => void;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return textOf(props.children);
  }
  return '';
}

function collectButtons(node: ReactNode, out: ButtonInfo[] = []): ButtonInfo[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.type === 'button') {
    out.push({
      label: textOf(element.props.children as ReactNode),
      onClick: element.props.onClick as (() => void) | undefined,
    });
  }
  if (typeof element.type === 'function') {
    const render = element.type as (props: Record<string, unknown>) => ReactNode;
    collectButtons(render(element.props), out);
  } else {
    collectButtons(element.props.children as ReactNode, out);
  }
  return out;
}

describe('KeyVaultPanel: смена действия очищает недописанное значение секрета', () => {
  it('rotate → другое действие не переносит введённый секрет в новую форму', () => {
    seedReady();
    let tree = renderPanel();
    let buttons = collectButtons(tree);
    const rotate = buttons.find((button) => button.label.includes('ротировать'));
    expect(rotate).toBeDefined();
    rotate!.onClick?.();

    // Форма подтверждения открыта, оператор ввёл значение, но передумал и
    // выбрал другое действие, не нажимая «Отмена».
    tree = renderPanel();
    expect(renderToStaticMarkup(tree!)).toContain('type="password"');
    (hooks.refs[0]!.current as { value: string }).value = 'stale-secret-for-slot-1';

    tree = renderPanel();
    buttons = collectButtons(tree);
    const addSlot2 = buttons.find((button) => button.label === 'добавить');
    expect(addSlot2).toBeDefined();
    addSlot2!.onClick?.();

    expect((hooks.refs[0]!.current as { value: string }).value).toBe('');
    const pending = hooks.states[2] as { kind: string; slot?: number };
    expect(pending).toMatchObject({ kind: 'add', slot: 2 });
  });
});
