const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const root = path.join(__dirname, '..');
function stub(rel, exportsObj) {
    const id = require.resolve(path.join(root, rel));
    require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
}

let dailyTotal = 0;
let balanceCalls = 0;
const queries = [];
const client = {
    async query(sql, params) {
        queries.push(sql);
        if (/FROM driver_profiles/.test(sql)) return { rowCount: 1, rows: [{ last_withdraw_at: null }] };
        if (/FROM payment_logs/.test(sql)) return { rows: [{ total: String(dailyTotal) }] };
        return { rows: [] };
    },
    release() {}
};
stub('db', { isConfigured: () => true, pool: { connect: async () => client }, query: async () => ({ rows: [] }) });
stub('services/withdrawalSafetyService', { assertAllowed: async () => {}, assertSufficientBalance: async () => {}, checkBalance: async () => {} });
stub('services/yandexFleetApi', { registerCacheLookup() {}, getDriverBalance: async () => { balanceCalls++; return { balance: 0 }; } });

const ctrl = require(path.join(root, 'controllers/driver.controller'));

async function call(amount) {
    let out = {};
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
    await ctrl.withdraw({ sessionDriver: { id: 'drv1' }, session: {}, body: { amount } }, res);
    return out;
}

test('tek seferde 30.000 TL ustu reddedilir, Yandex/DB ye gidilmez', async () => {
    queries.length = 0; balanceCalls = 0;
    const r = await call(30000.01);
    assert.strictEqual(r.status, 400);
    assert.match(r.body.message, /Tek seferde en fazla 30\.000,00 TL/);
    assert.strictEqual(queries.length, 0);
    assert.strictEqual(balanceCalls, 0);
});

test('tam 30.000 TL tek sefer limitine takilmaz', async () => {
    dailyTotal = 0; balanceCalls = 0;
    const r = await call(30000);
    assert.doesNotMatch(r.body.message, /Tek seferde|Günlük/);
    assert.strictEqual(balanceCalls, 1);
});

test('gunluk toplam 50.000 TL yi asarsa reddedilir ve kalan tutar soylenir', async () => {
    dailyTotal = 25000; balanceCalls = 0;
    const r = await call(25000.01);
    assert.strictEqual(r.status, 400);
    assert.match(r.body.message, /Bugün en fazla 25\.000,00 TL daha/);
    assert.strictEqual(balanceCalls, 0);
    assert.ok(queries.includes('ROLLBACK'));
});

test('gunluk limite tam esit cekime izin verilir', async () => {
    dailyTotal = 25000; balanceCalls = 0;
    const r = await call(25000);
    assert.doesNotMatch(r.body.message, /Günlük/);
    assert.strictEqual(balanceCalls, 1);
});

test('limit dolmussa yarin mesaji', async () => {
    dailyTotal = 49998;
    const r = await call(10);
    assert.match(r.body.message, /doldu/);
});
