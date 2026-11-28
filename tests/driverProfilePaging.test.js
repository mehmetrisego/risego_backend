'use strict';
const test = require('node:test');
const assert = require('node:assert');
const api = require('../services/yandexFleetApi');

// Sahte Yandex: offset>0 -> 429 (gercek davranis); updated_at.from filtresine uyar (dahil).
function fakePark(count, { sameStampEvery = 0 } = {}) {
  const base = Date.parse('2026-01-01T00:00:00Z');
  const rows = Array.from({ length: count }, (_, i) => {
    const t = sameStampEvery ? base + Math.floor(i / sameStampEvery) * 1000 : base + i * 1000;
    return { driver_profile: { id: 'd' + i }, updated_at: new Date(t).toISOString().replace('Z', '123+00:00') };
  });
  const calls = [];
  const http = {
    post: async (url, body) => {
      calls.push(body);
      if (body.offset > 0) { const e = new Error('Request failed with status code 429'); e.response = { status: 429 }; throw e; }
      const from = body.query.park.updated_at?.from;
      const list = from ? rows.filter(r => Date.parse(r.updated_at) >= Date.parse(from)) : rows;
      return { data: { total: list.length, driver_profiles: list.slice(0, body.limit) } };
    }
  };
  return { http, calls };
}

function withFake(fake, fn) {
  const r = api._resolveParkContext, t = api._throttledYandexRequest;
  api._resolveParkContext = () => ({ http: fake.http, parkId: 'p1' });
  api._throttledYandexRequest = f => f();
  return fn().finally(() => { api._resolveParkContext = r; api._throttledYandexRequest = t; });
}

test('1000 uzeri parkta tum profiller offset kullanmadan, tekrarsiz gelir', async () => {
  const fake = fakePark(2500, { sameStampEvery: 3 });
  const pages = [];
  const all = await withFake(fake, () => api.fetchDriverProfilesForParkSource({ partnerId: 'p1' }, { onPageComplete: p => pages.push(p) }));
  assert.strictEqual(all.length, 2500);
  assert.strictEqual(new Set(all.map(x => x.driver_profile.id)).size, 2500);
  assert.ok(fake.calls.every(c => c.offset === 0));
  assert.ok(fake.calls.every(c => c.sort_order[0].field === 'updated_at'));
  assert.strictEqual(pages[pages.length - 1].done, true);
  assert.strictEqual(pages[pages.length - 1].cursor, null);
});

test('maxPages ile durunca imlec doner, imlecten devam edilince kalanlar gelir', async () => {
  const fake = fakePark(2500);
  const first = [];
  const part1 = await withFake(fake, () => api.fetchDriverProfilesForParkSource({ partnerId: 'p1' }, { maxPages: 1, onPageComplete: p => first.push(p) }));
  assert.strictEqual(part1.length, 1000);
  assert.strictEqual(first[0].done, false);
  assert.ok(first[0].cursor);
  const part2 = await withFake(fake, () => api.fetchDriverProfilesForParkSource({ partnerId: 'p1' }, { startAfter: first[0].cursor }));
  const ids = new Set([...part1, ...part2].map(x => x.driver_profile.id));
  assert.strictEqual(ids.size, 2500);
});

test('kucuk parkta tek istek yeter', async () => {
  const fake = fakePark(40);
  const all = await withFake(fake, () => api.fetchDriverProfilesForParkSource({ partnerId: 'p1' }));
  assert.strictEqual(all.length, 40);
  assert.strictEqual(fake.calls.length, 1);
});
