'use strict';
const test = require('node:test');
const assert = require('node:assert');
const z = require('../services/ziraatService');

const wrap = (op, inner) => `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://tempuri.org/"><${op}Result>${inner}</${op}Result></${op}Response></soap:Body></soap:Envelope>`;

// 02.12.2026 canlı test cevapları
const SEND_OK = wrap('EftYapV2', '<HataKodu>0</HataKodu><HataAciklama>İşleminiz FAST olarak kayda alındı. Sorgu No:1000000001</HataAciklama><TalimatDetay><KullaniciErisimUid>X</KullaniciErisimUid><DekontNumarasi>202601011234F00001</DekontNumarasi><SorguNo>1000000001</SorguNo><TransferTipi>F</TransferTipi></TalimatDetay>');
const STATUS_PAID = wrap('DurumSorgulaV2', '<CevapKodu>0</CevapKodu><CevapMesaji>FAST işlemi gerçekleştirildi.</CevapMesaji><TalimatDetay><MuhasebeSubeKodu>1234</MuhasebeSubeKodu><MuhasebeTarihi>12.02.2026</MuhasebeTarihi><MuhasebeReferansi>F00001</MuhasebeReferansi><Tutar>1.0</Tutar><DekontNo>202601011234F00001</DekontNo><TalimatTipi>F</TalimatTipi><SorguReferansi>1000000001</SorguReferansi><IadeMuhasebeSubeKodu>0</IadeMuhasebeSubeKodu><IadeMuhasebeTarihi /><IadeMuhasebeReferansi /><IadeDekontNo /></TalimatDetay>');
const STATUS_NONE = wrap('DurumSorgulaV2', '<CevapKodu>23</CevapKodu><CevapMesaji>Kayıt bulunamadı</CevapMesaji><TalimatDetay><MuhasebeSubeKodu>0</MuhasebeSubeKodu><MuhasebeTarihi /><Tutar>0</Tutar><DekontNo /><IadeDekontNo /></TalimatDetay>');

test('EftYapV2 cevabi ic ice alanlar dahil okunur', () => {
  const r = z._test.parseResult('EftYapV2', SEND_OK);
  assert.strictEqual(r.HataKodu, '0');
  assert.strictEqual(r.DekontNumarasi, '202601011234F00001');
  assert.strictEqual(r.SorguNo, '1000000001');
  assert.strictEqual(r.TransferTipi, 'F');
});

test('durum siniflandirmasi: odendi / bulunamadi / iade / islemde / bilinmiyor', () => {
  assert.strictEqual(z.classifyStatus(z._test.parseResult('DurumSorgulaV2', STATUS_PAID)), 'paid');
  assert.strictEqual(z.classifyStatus(z._test.parseResult('DurumSorgulaV2', STATUS_NONE)), 'not_found');
  assert.strictEqual(z.classifyStatus({ CevapKodu: '0', CevapMesaji: 'FAST işlemi gerçekleştirildi.', DekontNo: 'D1', IadeDekontNo: 'I1' }), 'returned');
  assert.strictEqual(z.classifyStatus({ CevapKodu: '0', CevapMesaji: 'İşlem kuyrukta', DekontNo: '' }), 'in_progress');
  assert.strictEqual(z.classifyStatus({ CevapKodu: '11', CevapMesaji: 'System.Exception' }), 'unknown');
  assert.strictEqual(z.classifyStatus(null), 'unknown');
});

test('bos etiketler eksik alan sayilir, iade alanlari bos kalir', () => {
  const r = z._test.parseResult('DurumSorgulaV2', STATUS_PAID);
  assert.strictEqual(r.IadeDekontNo, '');
  assert.strictEqual(r.IadeMuhasebeTarihi, '');
});

test('zarf: kimlik basligi, kacirilmis degerler, sira korunur, null alan atlanir', () => {
  const xml = z._test.buildEnvelope('EftYapV2', [['a', 1], ['aliciAdSoyad', 'Ali & <Veli>'], ['b', null], ['c', 'x']], { username: 'U', password: 'p<&' });
  assert.ok(xml.includes('<tem:KullaniciAdi>U</tem:KullaniciAdi><tem:Sifre>p&lt;&amp;</tem:Sifre>'));
  assert.ok(xml.includes('<tem:aliciAdSoyad>Ali &amp; &lt;Veli&gt;</tem:aliciAdSoyad>'));
  assert.ok(!xml.includes('<tem:b>'));
  assert.ok(xml.indexOf('<tem:a>') < xml.indexOf('<tem:aliciAdSoyad>') && xml.indexOf('<tem:aliciAdSoyad>') < xml.indexOf('<tem:c>'));
});

test('anahtar ve yapilandirma kontrolu', () => {
  const keep = { ...process.env };
  try {
    delete process.env.BANK_PROVIDER;
    assert.strictEqual(z.isActive(), false);
    process.env.BANK_PROVIDER = 'Ziraat ';
    assert.strictEqual(z.isActive(), true);
    process.env.ZIRAAT_USERNAME = 'u'; process.env.ZIRAAT_PASSWORD = 'p'; process.env.ZIRAAT_CUSTOMER_NO = '0'; process.env.ZIRAAT_EK_NO = '5001';
    assert.strictEqual(z.isConfigured(), false);
    assert.throws(() => z.assertConfigured(), e => e.status === 503);
    process.env.ZIRAAT_CUSTOMER_NO = '12345678';
    assert.strictEqual(z.isConfigured(), true);
  } finally {
    for (const k of ['BANK_PROVIDER', 'ZIRAAT_USERNAME', 'ZIRAAT_PASSWORD', 'ZIRAAT_CUSTOMER_NO', 'ZIRAAT_EK_NO']) {
      if (k in keep) process.env[k] = keep[k]; else delete process.env[k];
    }
  }
});

test('transfer tipi etiketi ve durum kodu', () => {
  assert.strictEqual(z.transferTypeLabel('F'), 'FAST');
  assert.strictEqual(z.transferTypeLabel('Q'), 'Q');
  assert.strictEqual(z.statusCode(0), 'Z0');
  assert.strictEqual(z.statusCode(null), null);
});
