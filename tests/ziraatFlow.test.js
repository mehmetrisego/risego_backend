'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextAction, UNKNOWN_CHECK_OFFSETS_MIN } = require('../services/ziraatStatusService');
const { createSafetyService } = require('../services/withdrawalSafetyService');

const T0 = Date.parse('2026-12-02T12:00:00Z');
const row = (o = {}) => ({ status: 'bank_unknown', bank_retry_count: 0, bank_started_at: new Date(T0).toISOString(), yandex_refund_at: null, ...o });
const min = n => T0 + n * 60000;

test('odendi: aktif kayit basarili olur, kapanmis kayda dokunulmaz', () => {
  assert.equal(nextAction(row({ status: 'pending_bank' }), 'paid').action, 'success');
  assert.equal(nextAction(row({ status: 'bank_unknown' }), 'paid').action, 'success');
  assert.equal(nextAction(row({ status: 'success' }), 'paid').action, 'none');
});

test('geri donen transfer bir kez iade edilir', () => {
  assert.equal(nextAction(row({ status: 'success' }), 'returned').action, 'refund');
  assert.equal(nextAction(row({ status: 'pending_bank' }), 'returned').action, 'refund');
  assert.equal(nextAction(row({ status: 'success', yandex_refund_at: new Date().toISOString() }), 'returned').action, 'none');
});

test('belirsiz kayit bankada yoksa 1/4/8. dakikada sayilir, sonra admin kararina duser; asla iade/tekrar yok', () => {
  assert.deepEqual(UNKNOWN_CHECK_OFFSETS_MIN, [1, 4, 8]);
  assert.equal(nextAction(row(), 'not_found', min(0.5)).action, 'wait');
  assert.equal(nextAction(row(), 'not_found', min(1)).action, 'count_missing');
  assert.equal(nextAction(row({ bank_retry_count: 1 }), 'not_found', min(3)).action, 'wait');
  assert.equal(nextAction(row({ bank_retry_count: 1 }), 'not_found', min(4)).action, 'count_missing');
  assert.equal(nextAction(row({ bank_retry_count: 2 }), 'not_found', min(8)).action, 'count_missing');
  assert.equal(nextAction(row({ bank_retry_count: 3 }), 'not_found', min(9)).action, 'escalate');
  for (const st of ['not_found', 'in_progress', 'unknown']) {
    assert.ok(!['refund', 'success'].includes(nextAction(row({ bank_retry_count: 3 }), st, min(30)).action), st);
  }
});

test('banka kabul etti ama sorgu kaydi gormuyor: bekler, belirsize dusurmez', () => {
  assert.equal(nextAction(row({ status: 'pending_bank', bank_retry_count: 3 }), 'not_found', min(60)).action, 'wait');
});

test('belirsiz kayit bankada islemde bulunursa "bankada bekliyor" olur', () => {
  assert.equal(nextAction(row({ status: 'bank_unknown' }), 'in_progress').action, 'pending');
  assert.equal(nextAction(row({ status: 'bank_starting' }), 'in_progress').action, 'pending');
  assert.equal(nextAction(row({ status: 'pending_bank' }), 'in_progress').action, 'wait');
  assert.equal(nextAction(row({ status: 'pending_bank' }), 'unknown').action, 'wait');
});

test('Ziraat modunda bakiye kontrolleri banka cagrisi yapmaz, elle kapatilan sehir gecerli kalir', async () => {
  let uptCalls = 0;
  const state = { cities: ['kapali'], guard: { armed: true, revision: 0, lastObservationAt: 0, lastAutomaticStop: null } };
  const svc = createSafetyService({
    settings: { read: async () => structuredClone(state), update: async fn => { const s = structuredClone(state); fn(s); return s; } },
    upt: { getUptBalance: async () => { uptCalls++; return { success: true, tryBalanceRaw: '0,00' }; } },
    parkIds: () => ['kapali', 'acik'],
    balanceDisabled: () => true
  });
  assert.deepEqual(await svc.assertSufficientBalance(999999), { pool: null });
  await svc.assertAllowed('acik');
  await assert.rejects(svc.assertAllowed('kapali'), e => e.status === 503);
  const r = await svc.checkBalance(true);
  assert.equal(r.result.disabled, true);
  assert.equal(uptCalls, 0);
});
