import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { AccessPolicy } from '../access';
import { visibleNavItems } from '../consoleNav';
import type { ConsoleSectionId } from '../consoleNav';

interface SectionMenuProps {
  value: ConsoleSectionId;
  onSelect: (id: ConsoleSectionId) => void;
  /** Режим доступа: гость видит только публичные разделы. */
  access: AccessPolicy;
}

/**
 * Правое hamburger-меню разделов («три палки» справа в шапке).
 * Один раздел виден за раз — общей простыни на всю страницу больше нет.
 * Пункты рендерятся всегда (скрыты через hidden до открытия) — так
 * клавиатура/скринридеры и тесты видят полный список, а выбор цели
 * обычными кнопками не требует самодельной навигации стрелками.
 */
export function SectionMenu({ value, onSelect, access }: SectionMenuProps) {
  const [open, setOpen] = useState(false);
  const items = visibleNavItems(access);

  const handleSelect = (id: ConsoleSectionId): void => {
    onSelect(id);
    setOpen(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') setOpen(false);
  };

  return (
    <div className="section-menu" onKeyDown={handleKeyDown}>
      <button
        type="button"
        className="section-menu-btn"
        aria-label="Разделы консоли"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span aria-hidden="true">☰</span>
      </button>
      <nav
        className="section-menu-panel"
        aria-label="Разделы консоли"
        role="menu"
        hidden={!open}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-section-button={item.id}
            className="section-menu-item"
            aria-current={value === item.id ? 'page' : undefined}
            onClick={() => handleSelect(item.id)}
          >
            <strong>{item.label}</strong>
            <span>{item.description}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
