import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GUEST_ACCESS, accessFor } from '../access';
import type { Session } from '../auth/types';
import { CORE_REPO } from '../config';
import { CreateIssueForm } from './CreateIssueForm';

const SESSION: Session = {
  userId: 101,
  login: 'console-operator',
  name: 'Console Operator',
  avatarUrl: null,
  accessToken: 'operator-oauth-token',
  scopes: 'read:user,public_repo,repo',
  createdAt: '2026-12-17T00:00:00.000Z',
};

const AUTHENTICATED = accessFor(SESSION);
const OTHER_REPO = 'free-autonomy-harness/fain';

describe('CreateIssueForm: guest-инвариант', () => {
  it('гость не видит форму вовсе (capability-guard, не CSS)', () => {
    const guestHtml = renderToStaticMarkup(
      <CreateIssueForm access={GUEST_ACCESS} accessToken="ignored" />,
    );
    expect(guestHtml).toBe('');
  });

  it('гость не видит форму и с переданными targets', () => {
    const guestHtml = renderToStaticMarkup(
      <CreateIssueForm
        access={GUEST_ACCESS}
        accessToken="ignored"
        targets={[{ alias: 'console', repo: CORE_REPO }]}
      />,
    );
    expect(guestHtml).toBe('');
    expect(guestHtml).not.toContain('display:none');
  });
});

describe('CreateIssueForm: операторская форма', () => {
  it('оператор видит поля title/body/repo и submit', () => {
    const html = renderToStaticMarkup(<CreateIssueForm access={AUTHENTICATED} accessToken={SESSION.accessToken} />);
    expect(html).toContain('Создать issue');
    expect(html).toContain('id="issue-title"');
    expect(html).toContain('id="issue-body"');
    expect(html).toContain('id="issue-repo"');
    expect(html).toContain('type="submit"');
    // Без targets repo по умолчанию — fah-core.
    expect(html).toContain(`value="${CORE_REPO}"`);
  });

  it('labels до выбора repo показывают подсказку, а не список', () => {
    const html = renderToStaticMarkup(<CreateIssueForm access={AUTHENTICATED} accessToken={SESSION.accessToken} />);
    expect(html).toContain('Укажите корректный репозиторий');
    expect(html).not.toContain('type="checkbox"');
  });

  it('targets дают селектор проекта и автоматический target-лейбл для fah-core', () => {
    const html = renderToStaticMarkup(
      <CreateIssueForm
        access={AUTHENTICATED}
        accessToken={SESSION.accessToken}
        targets={[{ alias: 'console', repo: CORE_REPO }]}
      />,
    );
    expect(html).toContain('id="issue-target"');
    expect(html).toContain('value="console"');
    expect(html).toContain(CORE_REPO);
    expect(html).toContain('target:console');
    expect(html).toContain('Другой репозиторий…');
  });

  it('для проектного repo target-лейбл не предлагается', () => {
    const html = renderToStaticMarkup(
      <CreateIssueForm
        access={AUTHENTICATED}
        accessToken={SESSION.accessToken}
        initialRepo={OTHER_REPO}
      />,
    );
    expect(html).toContain(`value="${OTHER_REPO}"`);
    expect(html).not.toContain('target:');
  });
});
