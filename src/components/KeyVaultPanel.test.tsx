import { isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../auth/types';
import { keySlotSecretName } from '../keyVault';
import type { KeyVaultSnapshot } from '../keyVault';

/**
 * Тест KeyVaultPanel без jsdom (его нет в зависимостях, как и в остальных
 * компонентных тестах): прямой вызов компонента с подменёнными хуками React
 * даёт доступ к onClick-обработчикам, а renderToStaticMarkup — к разметке.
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

const keyVaultMock = vi.hoisted(() => ({
  performKeyAction: vi.fn(),
}));

vi.mock('../keyVault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../keyVault')>();
  return {
    ...actual,
    performKeyAction: keyVaultMock.performKeyAction,
  };
});

import { KeyVaultPanel, formatUpdatedAt } from './KeyVaultPanel';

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
  slotCount: 1,
  slotCountRaw: '1',
  slots: [
    {
      slot: 1,
      secretName: keySlotSecretName(1),
      set: true,
      updatedAt: '2026-02-01T10:00:00Z',
      mask: null,
      source: 'repo',
    },
  ],
  extraSecrets: [],
  keySource: 'numbered',
  orgSecretNamesAll: [],
  orgProviderSecretNames: [],
  orgSecretsUnavailable: false,
  effectiveSlots: 1,
};

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

function seedReady(snapshot: KeyVaultSnapshot = SNAPSHOT): void {
  // Порядок useState в KeyVaultPanel: load, nonce, pending, toName,
  // slotsDraft, result, busy, reauthError.
  hooks.states = [
    { phase: 'ready', snapshot },
    0,
    null,
    '',
    '',
    { phase: 'idle' },
    false,
    null,
  ];
  hooks.refs = [{ current: { value: 'secret-value-123' } }];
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
  disabled?: boolean;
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
      disabled: element.props.disabled === true,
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

beforeEach(() => {
  keyVaultMock.performKeyAction.mockReset();
});

describe('KeyVaultPanel: невалидный updated_at не роняет рендер', () => {
  it('formatUpdatedAt: null → «—», невалидная дата → «неизвестно», валидная форматируется', () => {
    expect(formatUpdatedAt(null)).toBe('—');
    expect(formatUpdatedAt('not-a-date')).toBe('неизвестно');
    expect(formatUpdatedAt('')).toBe('неизвестно');
    expect(formatUpdatedAt('2026-02-01T10:00:00Z')).not.toBe('неизвестно');
  });

  it('таблица с невалидным updatedAt рендерится без RangeError и без «Invalid time value»', () => {
    seedReady({
      ...SNAPSHOT,
      slots: [{ ...SNAPSHOT.slots[0]!, updatedAt: 'not-a-date' }],
    });
    const tree = renderPanel();
    expect(tree).not.toBeNull();
    let html = '';
    expect(() => {
      html = renderToStaticMarkup(tree!);
    }).not.toThrow();
    expect(html).toContain('неизвестно');
    expect(html).not.toContain('Invalid time value');
  });
});

describe('KeyVaultPanel: busy сбрасывается после ошибки (try/finally)', () => {
  it('отказ performKeyAction (AbortError) сбрасывает busy и показывает ошибку, а не залипает', async () => {
    keyVaultMock.performKeyAction.mockRejectedValueOnce(
      new DOMException('aborted by user', 'AbortError'),
    );
    seedReady();
    let tree = renderPanel();
    let buttons = collectButtons(tree);
    const rotate = buttons.find((button) => button.label.includes('ротировать'));
    expect(rotate).toBeDefined();
    rotate!.onClick?.();
    // pending = rotate; перерисовываем с новым состоянием.
    tree = renderPanel();
    buttons = collectButtons(tree);
    const confirm = buttons.find((button) => button.label.includes('Записать ключ'));
    expect(confirm).toBeDefined();
    expect(confirm!.disabled).toBe(false);
    confirm!.onClick?.();
    await flush();
    await flush();
    expect(keyVaultMock.performKeyAction).toHaveBeenCalledTimes(1);
    // busy (индекс 6 useState) обязан сброситься даже при исключении.
    expect(hooks.states[6]).toBe(false);
    expect(hooks.states[5]).toMatchObject({ phase: 'error' });
    const html = renderToStaticMarkup(renderPanel()!);
    expect(html).not.toContain('Выполняем запрос к GitHub…');
    expect(html).toContain('Действие не выполнено');
  });
});
