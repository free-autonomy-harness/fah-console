import { MAIN_NAV_ITEMS, OPERATOR_SECTION_ANCHOR_ID } from '../consoleNav';
import type { ConsoleSectionId } from '../consoleNav';

interface StartNavigationProps {
  value: ConsoleSectionId;
  onSelect: (id: ConsoleSectionId) => void;
}

/**
 * Стартовый выбор основного сценария (P6.5): доступная radio-группа.
 * Каждый пункт — один `<label>` с radio внутри: клик по всей карточке,
 * нативная навигация стрелками и focus-состояние через `:focus-within`.
 * Операторский раздел намеренно вне группы — отдельной ссылкой ниже.
 */
export function StartNavigation({ value, onSelect }: StartNavigationProps) {
  return (
    <nav className="start-nav" aria-labelledby="start-nav-title">
      <p className="eyebrow">Сначала выберите действие</p>
      <h2 id="start-nav-title">Что хотите сделать?</h2>
      <p className="start-nav-hint">
        Выберите сценарий — страница прокрутится к нужному разделу. Клавиатура: Tab и стрелки.
      </p>
      <div className="choice-grid" role="radiogroup" aria-label="Основные действия">
        {MAIN_NAV_ITEMS.map((item) => (
          <label key={item.id} className="choice-option">
            <input
              type="radio"
              className="choice-input"
              name="console-main-section"
              value={item.id}
              checked={value === item.id}
              onChange={() => onSelect(item.id)}
            />
            <span className="choice-text">
              <strong className="choice-title">{item.label}</strong>
              <span className="choice-description">{item.description}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="start-nav-operator">
        Редкие операторские функции (runbook, ручные шаги) не входят в основной сценарий:{' '}
        <a className="choice-operator-link" href={`#${OPERATOR_SECTION_ANCHOR_ID}`}>
          Оператору
        </a>
      </p>
    </nav>
  );
}
