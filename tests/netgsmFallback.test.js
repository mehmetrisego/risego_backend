const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const root = path.join(__dirname, '..');
function stub(rel, exportsObj) {
    const id = require.resolve(rel.startsWith('.') ? path.join(root, rel) : rel, { paths: [root] });
    require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
}

let calls = [];
let script = [];
stub('axios', {
    post: async (url, payload) => {
        calls.push({ url, payload });
        const next = script.shift();
        if (next instanceof Error) throw next;
        return next;
    },
});
stub('./config', {
    netgsm: { baseUrl: 'https://netgsm.test', endpoint: '/sms/rest/v2/otp', username: 'u', usercode: 'p', msgheader: 'RISE LTD' },
});
const netgsm = require(path.join(root, 'services/netgsmService'));

const timeout = () => Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
const httpErr = (status, data) => Object.assign(new Error('Request failed'), { response: { status, data } });
const run = async (...steps) => { calls = []; script = steps; return netgsm.sendOtpSms('+905551112233', 'Kod: 123456'); };

test('OTP basariliysa yedek kullanilmaz', async () => {
    const r = await run({ data: { code: '00', jobid: 'j1' } });
    assert.deepStrictEqual([r.success, r.channel, calls.length], [true, 'otp', 1]);
    assert.match(calls[0].url, /\/otp$/);
});

test('OTP zaman asiminda normal SMS ile gider', async () => {
    const r = await run(timeout(), { data: { code: '00', jobid: 'j2' } });
    assert.deepStrictEqual([r.success, r.channel, r.jobId, calls.length], [true, 'sms', 'j2', 2]);
    assert.match(calls[1].url, /\/send$/);
    assert.deepStrictEqual(calls[1].payload.messages, [{ msg: 'Kod: 123456', no: '5551112233' }]);
    assert.strictEqual(calls[1].payload.msgheader, 'RISE LTD');
});

test('code 100 internal error yedege gecer', async () => {
    const r = await run({ data: { code: '100', description: 'internal error' } }, { data: { code: '00', jobid: 'j3' } });
    assert.deepStrictEqual([r.success, r.channel, calls.length], [true, 'sms', 2]);
});

test('HTTP 5xx yedege gecer', async () => {
    const r = await run(httpErr(503, {}), { data: { code: '00', jobid: 'j4' } });
    assert.deepStrictEqual([r.success, r.channel], [true, 'sms']);
});

test('kalici hatada (sifre/baslik/limit) yedek denenmez', async () => {
    for (const code of ['30', '40', '70', '85']) {
        const r = await run(httpErr(406, { code }));
        assert.deepStrictEqual([r.success, r.channel, calls.length], [false, 'otp', 1], code);
    }
});

test('ikisi de basarisizsa hata doner, ucuncu deneme yok', async () => {
    const r = await run(timeout(), timeout());
    assert.deepStrictEqual([r.success, r.channel, calls.length], [false, 'sms', 2]);
    assert.ok(r.error);
});

test('gecersiz numarada hic istek atilmaz', async () => {
    calls = [];
    const r = await netgsm.sendOtpSms('123', 'x');
    assert.deepStrictEqual([r.success, calls.length], [false, 0]);
});
