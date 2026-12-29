import { describe, expect, it } from 'vitest';
import {
  effectiveSlotCount,
  keySlotSecretName,
  loadKeyVaultState,
  MAX_KEY_SLOTS,
} from './keyVault';
import { KEY_VAULT_REPO } from './config';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status });
}

function loadWithSecrets(names: string[]) {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `https://api.github.com/repos/${KEY_VAULT_REPO}`) {
      return jsonResponse({ permissions: { admin: true, push: true } });
    }
    if (url.includes('/actions/secrets?per_page=')) {
      return jsonResponse({
        total_count: names.length,
        secrets: names.map((name) => ({ name, updated_at: '2026-02-01T00:00:00Z' })),
      });
    }
    if (url.includes('/actions/variables/')) return jsonResponse({ message: 'Not Found' }, 404);
    if (url.includes('/actions/organization-secrets')) {
      return jsonResponse({ total_count: 0, secrets: [] });
    }
    return jsonResponse({}, 404);
  }) as unknown as typeof fetch;
  return loadKeyVaultState('token', 'boss', { fetchImpl });
}

describe('audit8: слот провайдера вне контракта 1..MAX_KEY_SLOTS', () => {
  it('огромный номер суффикса не разворачивает таблицу на миллионы строк, а уходит в extraSecrets', async () => {
    const rogue = keySlotSecretName(2_000_000);
    const result = await loadWithSecrets([rogue]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Раньше maxDetectedSlot=2_000_000 → effectiveSlots=2_000_000 → 2 млн
    // строк в KeyVaultPanel (зависание/падение рендера браузера).
    expect(result.snapshot.effectiveSlots).toBeLessThanOrEqual(MAX_KEY_SLOTS);
    expect(result.snapshot.slots.length).toBeLessThanOrEqual(MAX_KEY_SLOTS);
    expect(result.snapshot.extraSecrets.map((item) => item.name)).toEqual([rogue]);
  });

  it('слот _0 не теряется и не выдаёт keySource=numbered: он в extraSecrets, таблица без него', async () => {
    const zero = keySlotSecretName(0);
    const result = await loadWithSecrets([zero]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Раньше _0 давал slot=0 → keySource='numbered', слот 1 показывал имя _1
    // как «не задан», а сам секрет _0 не показывался нигде.
    expect(result.snapshot.extraSecrets.map((item) => item.name)).toEqual([zero]);
    expect(result.snapshot.keySource).toBe('none');
    expect(result.snapshot.slots.every((slot) => slot.set === false)).toBe(true);
  });

  it('слот _13 (выше MAX_KEY_SLOTS) не расширяет таблицу сверх контракта', async () => {
    const over = keySlotSecretName(MAX_KEY_SLOTS + 1);
    const result = await loadWithSecrets([over]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.effectiveSlots).toBeLessThanOrEqual(MAX_KEY_SLOTS);
    expect(result.snapshot.extraSecrets.map((item) => item.name)).toEqual([over]);
  });

  it('слот _01 с ведущим нулём не считается слотом 1 и виден в extraSecrets', async () => {
    const padded = keySlotSecretName(1).replace(/1$/, '01');
    const result = await loadWithSecrets([padded]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Раньше Number('01')=1 → maxDetectedSlot=1, keySource='numbered',
    // но таблица смотрела _1 (unset), а _01 не попадал ни в slots, ни в
    // extraSecrets — тот же класс «невидимого секрета», что P3.
    expect(result.snapshot.extraSecrets.map((item) => item.name)).toEqual([padded]);
    expect(result.snapshot.keySource).toBe('none');
    expect(result.snapshot.slots.every((slot) => slot.set === false)).toBe(true);
  });

  it('слоты _0, _13 и _01 не являются слотами; _1 и _12 валидны', async () => {
    const names = [
      keySlotSecretName(0),
      keySlotSecretName(MAX_KEY_SLOTS + 1),
      keySlotSecretName(1).replace(/1$/, '01'),
    ];
    const result = await loadWithSecrets(names);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.extraSecrets.map((item) => item.name)).toEqual(names);
    expect(result.snapshot.keySource).toBe('none');
    const valid = await loadWithSecrets([keySlotSecretName(1), keySlotSecretName(MAX_KEY_SLOTS)]);
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.snapshot.extraSecrets).toEqual([]);
    expect(valid.snapshot.keySource).toBe('numbered');
    expect(valid.snapshot.effectiveSlots).toBe(MAX_KEY_SLOTS);
  });

  it('валидный слот 12 и нормальные слоты показываются как раньше', async () => {
    const first = keySlotSecretName(1);
    const last = keySlotSecretName(MAX_KEY_SLOTS);
    const result = await loadWithSecrets([first, last]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.effectiveSlots).toBe(MAX_KEY_SLOTS);
    expect(result.snapshot.slots).toHaveLength(MAX_KEY_SLOTS);
    expect(result.snapshot.slots[0]).toMatchObject({ slot: 1, set: true, source: 'repo' });
    expect(result.snapshot.slots[MAX_KEY_SLOTS - 1]).toMatchObject({
      slot: MAX_KEY_SLOTS,
      set: true,
      source: 'repo',
    });
    expect(result.snapshot.extraSecrets).toEqual([]);
  });

  it('effectiveSlotCount ограничен MAX_KEY_SLOTS сверху и не ломает обычные значения', () => {
    expect(effectiveSlotCount(null, 0)).toBe(1);
    expect(effectiveSlotCount(3, 0)).toBe(3);
    expect(effectiveSlotCount(2, 5)).toBe(5);
    expect(effectiveSlotCount(null, 4)).toBe(4);
    expect(effectiveSlotCount(null, 2_000_000)).toBe(MAX_KEY_SLOTS);
    expect(effectiveSlotCount(999, 0)).toBe(MAX_KEY_SLOTS);
    expect(effectiveSlotCount(null, Number.POSITIVE_INFINITY)).toBe(1);
    expect(effectiveSlotCount(Number.POSITIVE_INFINITY, 0)).toBe(1);
    expect(effectiveSlotCount(Number.NaN, 0)).toBe(1);
    expect(effectiveSlotCount(3.9, 0)).toBe(3);
    expect(effectiveSlotCount(null, -5)).toBe(1);
  });
});
