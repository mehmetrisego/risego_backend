'use strict';
// Ziraat banka adiminin para guvenligi kurallari: belirsiz sonucta asla iade/tekrar yok,
// iade yalnizca banka reddedip durum sorgusu "kayit yok" dediginde.
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const ziraat = require('../services/ziraatService');
const paymentService = require('../services/paymentService');
const { sendViaZiraat } = paymentService._test;

const ctx = {
  driverId: 'd1', fullName: 'Ali Veli', ibanClean: 'TR330006100519786457841326', numAmount: 100,
  yandexDeductAmount: 104, parkPartnerId: 'p1', tx: 'wd_test1', startedAt: Date.now()
};

function stub(t, { send, statuses = [] }) {
  const calls = { sql: [], sends: 0, refunds: 0, queries: 0 };
  t.mock.method(db, 'isConfigured', () => true);
  t.mock.method(db, 'query', async (sql, params) => { calls.sql.push({ sql, params }); return { rowCount: 1, rows: [] }; });
  t.mock.method(ziraat, 'sendTransfer', async () => { calls.sends++; if (send instanceof Error) throw send; return send; });
  t.mock.method(ziraat, 'queryTransfer', async () => { const s = statuses[Math.min(calls.queries, statuses.length - 1)]; calls.queries++; if (s instanceof Error) throw s; return s; });
  t.mock.method(paymentService, 'refundYandexAfterBankFailure', async () => { calls.refunds++; return true; });
  calls.statusWrites = () => calls.sql.map(c => c.params).filter(p => Array.isArray(p)).map(p => p.find(v => ['pending_bank', 'bank_unknown', 'refunded', 'error', 'success'].includes(v))).filter(Boolean);
  return calls;
}
const paid = { state: 'paid', code: 0, dekontNo: 'D1', muhasebeRef: 'M1', message: 'FAST işlemi gerçekleştirildi.' };
const none = { state: 'not_found', code: 23, message: 'Kayıt bulunamadı' };
const accepted = { accepted: true, code: 0, message: 'İşleminiz FAST olarak kayda alındı.', dekontNo: 'D1', sorguNo: 'S1', transferType: 'F' };
const rejected = { accepted: false, code: 7, message: 'Yetersiz bakiye' };

test('kabul + FAST gerceklesti: once bankada bekliyor, sonra basarili; iade yok, tek gonderim', async (t) => {
  const c = stub(t, { send: accepted, statuses: [paid] });
  const r = await sendViaZiraat(ctx);
  assert.equal(r.status, 'success');
  assert.equal(c.sends, 1);
  assert.equal(c.refunds, 0);
  assert.ok(c.sql.some(x => /status = 'success'/.test(x.sql)));
});

test('kabul ama ilk sorgu cevapsiz: bankada bekliyor kalir, takip kesinlestirir', async (t) => {
  const c = stub(t, { send: accepted, statuses: [new Error('timeout')] });
  const r = await sendViaZiraat(ctx);
  assert.equal(r.status, 'pending_bank');
  assert.equal(c.refunds, 0);
});

test('gonderim cevapsiz (zaman asimi): belirsiz, iade ve tekrar YOK', async (t) => {
  const c = stub(t, { send: Object.assign(new Error('Ziraat EftYapV2 yanıt vermedi'), { code: 'ZIRAAT_NO_RESPONSE' }), statuses: [none] });
  await assert.rejects(sendViaZiraat(ctx), /sonucu belirsiz/);
  assert.equal(c.sends, 1);
  assert.equal(c.refunds, 0);
  assert.ok(c.statusWrites().includes('bank_unknown'));
});

test('banka reddetti ve kayit yok: Yandex iadesi yapilir', async (t) => {
  const c = stub(t, { send: rejected, statuses: [none] });
  await assert.rejects(sendViaZiraat(ctx), /iade edildi/);
  assert.equal(c.refunds, 1);
  assert.ok(c.statusWrites().includes('refunded'));
});

test('banka reddetti ama bankada kayit var ya da sorgu basarisiz: belirsiz, iade YOK', async (t) => {
  for (const st of [paid, { state: 'in_progress', code: 0 }, new Error('timeout')]) {
    const c = stub(t, { send: rejected, statuses: [st] });
    await assert.rejects(sendViaZiraat(ctx), /sonucu belirsiz/);
    assert.equal(c.refunds, 0, String(st.state || st.message));
    t.mock.restoreAll();
  }
});
