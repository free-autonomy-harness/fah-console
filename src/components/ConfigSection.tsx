import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AccessPolicy } from '../access';
import { hasCapability } from '../access';
import type { Session } from '../auth/types';
import {
  API_KEY_TEMPLATES,
  CORE_REPO,
  MODEL_TEMPLATES,
  SHARED_REPOS,
  SHARED_REPO_OWNER,
} from '../config';
import { createIssue } from '../issueTasks';

interface ConfigSectionProps {
  access: AccessPolicy;
  session: Session | null;
}

type ProposalMode = 'api-keys' | 'model-template';

type SubmitState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'error'; message: string }
  | { status: 'created'; issueUrl: string; issueNumber: number };

/**
 * Раздел «Конфиг»: снимок главного конфига (manage) и правки через issue.
 *
 * Консоль не пишет в репозиторий напрямую: форма создаёт issue в fah-core
 * с машиночитаемым описанием правки — харнес применяет её в магазинном
 * fah.config.yml, а config-sync разносит по остальным репо. Гость видит
 * только чтение (значений секретов в конфиге нет по построению).
 */
export function ConfigSection({ access, session }: ConfigSectionProps) {
  const canEdit = session !== null && hasCapability(access, 'createRepository');
  const [mode, setMode] = useState<ProposalMode>('api-keys');
  const [family, setFamily] = useState(API_KEY_TEMPLATES[0]?.family ?? 'NVIDIA_API_KEY');
  const [indexTo, setIndexTo] = useState('16');
  const [alias, setAlias] = useState('');
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [modelFamily, setModelFamily] = useState(API_KEY_TEMPLATES[0]?.family ?? 'NVIDIA_API_KEY');
  const [comment, setComment] = useState('');
  const [submitState, setSubmitState] = useState<SubmitState>({ status: 'idle' });
  const submitting = useRef(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!canEdit || session === null || submitting.current) return;
    if (submitState.status === 'submitting' || submitState.status === 'created') return;
    submitting.current = true;
    setSubmitState({ status: 'submitting' });
    const title =
      mode === 'api-keys'
        ? `[config] api_keys ${family}: to=${indexTo}`
        : `[config] model_template ${alias || '(без алиаса)'}`;
    const lines = [
      'Правка главного конфига FAH (применить в fah-manage-settings/fah.config.yml,',
      'дальше разнесёт config-sync):',
      '',
    ];
    if (mode === 'api-keys') {
      lines.push(`- api_keys.${family}.to = ${indexTo} (selection: random из присутствующих)`);
    } else {
      lines.push(
        `- model_templates.${alias}: provider=${provider}, model=${model}, api_key_family=${modelFamily}`,
      );
    }
    if (comment.trim() !== '') lines.push('', comment.trim());
    try {
      const result = await createIssue(
        session.accessToken,
        { repo: CORE_REPO, title, body: lines.join('\n'), labels: [] },
        { access },
      );
      if (result.ok) {
        setSubmitState({ status: 'created', issueUrl: result.issueUrl, issueNumber: result.issueNumber });
      } else {
        setSubmitState({ status: 'error', message: result.message });
      }
    } catch {
      setSubmitState({ status: 'error', message: 'Не удалось создать issue: непредвиденная ошибка.' });
    } finally {
      submitting.current = false;
    }
  };

  return (
    <section className="config-section" aria-labelledby="config-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Главный конфиг · fah-manage-settings</p>
          <h2 id="config-title">Конфиг</h2>
        </div>
      </div>
      <p className="config-note">
        Снимок на момент сборки консоли. Источник правды —{' '}
        <code>fah-manage-settings/fah.config.yml</code>; правка здесь создаёт issue харнесу,
        он применяет её в главном конфиге и синк разносит по остальным репо. Значений ключей
        в конфиге нет — только имена семейств, диапазоны и шаблоны моделей.
      </p>

      <h3>Репозитории</h3>
      <ul className="config-list">
        {Object.entries(SHARED_REPOS).map(([role, name]) => (
          <li key={role}>
            <code>{role}</code> → <code>{SHARED_REPO_OWNER}/{name}</code>
          </li>
        ))}
      </ul>

      <h3>Шаблоны ключей</h3>
      <ul className="config-list">
        {API_KEY_TEMPLATES.map((template) => (
          <li key={template.family}>
            <code>{template.family}</code>: индексы {template.from}..{template.to}, выбор:{' '}
            {template.selection} из присутствующих в env
          </li>
        ))}
      </ul>

      <h3>Шаблоны моделей</h3>
      <ul className="config-list">
        {MODEL_TEMPLATES.map((template) => (
          <li key={template.alias}>
            <code>{template.alias}</code>: {template.provider} · <code>{template.model}</code> ·
            ключ <code>{template.apiKeyFamily}</code>
          </li>
        ))}
      </ul>

      {canEdit ? (
        <form className="config-form" onSubmit={(event) => void handleSubmit(event)}>
          <h3>Предложить правку конфига</h3>
          <label>
            Что правим
            <select value={mode} onChange={(event) => setMode(event.target.value as ProposalMode)}>
              <option value="api-keys">Диапазон ключей (api_keys)</option>
              <option value="model-template">Шаблон модели (model_templates)</option>
            </select>
          </label>
          {mode === 'api-keys' ? (
            <>
              <label>
                Семейство ключа
                <select value={family} onChange={(event) => setFamily(event.target.value)}>
                  {API_KEY_TEMPLATES.map((template) => (
                    <option key={template.family} value={template.family}>
                      {template.family}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Индекс «до» (to, 1..64)
                <input
                  type="number"
                  min={1}
                  max={64}
                  value={indexTo}
                  onChange={(event) => setIndexTo(event.target.value)}
                  required
                />
              </label>
            </>
          ) : (
            <>
              <label>
                Алиас модели
                <input value={alias} onChange={(event) => setAlias(event.target.value)} required />
              </label>
              <label>
                Провайдер
                <input value={provider} onChange={(event) => setProvider(event.target.value)} required />
              </label>
              <label>
                Модель
                <input value={model} onChange={(event) => setModel(event.target.value)} required />
              </label>
              <label>
                Семейство ключа
                <select value={modelFamily} onChange={(event) => setModelFamily(event.target.value)}>
                  {API_KEY_TEMPLATES.map((template) => (
                    <option key={template.family} value={template.family}>
                      {template.family}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <label>
            Комментарий (необязательно)
            <textarea value={comment} onChange={(event) => setComment(event.target.value)} rows={3} />
          </label>
          {submitState.status === 'error' && (
            <p className="config-error" role="alert">{submitState.message}</p>
          )}
          {submitState.status === 'created' ? (
            <p className="config-ok" role="status">
              Issue создан:{' '}
              <a href={submitState.issueUrl} target="_blank" rel="noreferrer">
                #{submitState.issueNumber}
              </a>
            </p>
          ) : (
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitState.status === 'submitting'}
            >
              {submitState.status === 'submitting' ? 'Отправляем…' : 'Отправить правку issue'}
            </button>
          )}
        </form>
      ) : (
        <p className="config-note">Войдите, чтобы предлагать правки конфига.</p>
      )}
    </section>
  );
}
