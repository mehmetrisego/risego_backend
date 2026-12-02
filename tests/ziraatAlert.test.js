'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const netgsm = require('../services/netgsmService');
const alert = require('../services/ziraatAlertService');

function setup(t, phones = '905000000001,905000000002') {
  alert._test.reset();
  const keep = process.env.ZIRAAT_LOW_BALANCE_ALERT_PHONES;
  process.env.ZIRAAT_LOW_BALANCE_ALERT_PHONES = phones;
  t.after(() => { if (keep === undefined) delete process.env.ZIRAAT_LOW_BALANCE_ALERT_PHONES; else process.env.ZIRAAT_LOW_BALANCE_ALERT_PHONES = keep; });
  const sent = [];
  t.mock.method(netgsm, 'sendOtpSms', async (phone, msg) => { sent.push({ phone, msg }); return { success: true }; });
  return sent;
}

test('yalnizca kod 25 icin SMS gider, iki numaraya da', async (t) => {
  const sent = setup(t);
  assert.equal((await alert.notifyIfInsufficientBalance({ code: 7, amount: 100, now: 1 })).sent, false);
  const r = await alert.notifyIfInsufficientBalance({ code: 25, amount: 1500.4, now: 1000 });
  assert.equal(r.delivered, 2);
  assert.deepEqual(sent.map(s => s.phone), ['905000000001', '905000000002']);
  assert.match(sent[0].msg, /bakiye yetersiz/);
  assert.ok(sent[0].msg.length <= 160);
});

test('30 dakika icinde ikinci SMS gitmez; sonra bastirilan red sayisi yazilir', async (t) => {
  const sent = setup(t, '905000000001');
  await alert.notifyIfInsufficientBalance({ code: 25, amount: 100, now: 0 });
  assert.equal((await alert.notifyIfInsufficientBalance({ code: 25, amount: 200, now: 10 * 60000 })).reason, 'cooldown');
  assert.equal((await alert.notifyIfInsufficientBalance({ code: 25, amount: 300, now: 20 * 60000 })).reason, 'cooldown');
  await alert.notifyIfInsufficientBalance({ code: 25, amount: 400, now: 31 * 60000 });
  assert.equal(sent.length, 2);
  assert.match(sent[1].msg, /\+2 red daha/);
});

test('numara tanimli degilse SMS denenmez', async (t) => {
  const sent = setup(t, '');
  assert.equal((await alert.notifyIfInsufficientBalance({ code: 25, amount: 100, now: 0 })).reason, 'no_phones');
  assert.equal(sent.length, 0);
});
