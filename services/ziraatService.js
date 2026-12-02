'use strict';
/**
 * services/ziraatService.js
 *
 * Ziraat Bankası NKY Para Transferi SOAP istemcisi.
 *   EftYapV2                  -> tek adımda transfer (alıcı bankaya göre FAST / EFT / havale)
 *   DurumSorgulaV2            -> bizim referansımızla (musteriReferansi) transfer durumu
 *   SorgulaParaTransferDekont -> PDF dekont (base64)
 * Kimlik: SOAP başlığında SecuredWebServiceHeader (KullaniciAdi / Sifre).
 *
 * 02.12.2026 canlı test (1 TL, FAST): EftYapV2 HataKodu 0 "İşleminiz FAST olarak kayda alındı";
 * DurumSorgulaV2 CevapKodu 0 "FAST işlemi gerçekleştirildi"; olmayan referans CevapKodu 23 "Kayıt bulunamadı".
 * Bakiye sorgulama metodu yoktur.
 */

const axios = require('axios');

const DEFAULT_ENDPOINT = 'https://odm.ziraatbank.com.tr:12178/NKYParaTransferiWS/NKYParaTransferiWS.asmx';
const SEND_TIMEOUT_MS = 40000;   // güvenli kapanışın 45 sn beklemesinin altında
const QUERY_TIMEOUT_MS = 20000;
const NOT_FOUND_CODE = 23;
const TRANSFER_TYPES = { F: 'FAST', E: 'EFT', H: 'Havale' };

function config() {
    return {
        endpoint: process.env.ZIRAAT_ENDPOINT || DEFAULT_ENDPOINT,
        username: process.env.ZIRAAT_USERNAME || '',
        password: process.env.ZIRAAT_PASSWORD || '',
        customerNo: Number(process.env.ZIRAAT_CUSTOMER_NO || 0),
        ekNo: Number(process.env.ZIRAAT_EK_NO || 0),
        paymentReason: Number(process.env.ZIRAAT_PAYMENT_REASON || 99),
        description: process.env.ZIRAAT_DESCRIPTION || 'RiseGo surucu odemesi'
    };
}

/** Yeni çekimler Ziraat ile mi gönderiliyor? (BANK_PROVIDER=ziraat) */
function isActive() {
    return String(process.env.BANK_PROVIDER || '').trim().toLowerCase() === 'ziraat';
}

function isConfigured() {
    const c = config();
    return Boolean(c.username && c.password && c.customerNo > 0 && c.ekNo > 0);
}

function assertConfigured() {
    if (isConfigured()) return;
    const error = new Error('Para çekme işlemi şu anda alınamıyor; banka bağlantısı yapılandırılmamış.');
    error.status = 503;
    error.code = 'ZIRAAT_NOT_CONFIGURED';
    throw error;
}

function xmlEscape(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function xmlUnescape(value) {
    return String(value ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
}

/** fields: [[ad, değer], ...] — sıra WSDL'deki sıradır. */
function buildEnvelope(op, fields, credentials = config()) {
    const body = fields
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `<tem:${k}>${xmlEscape(v)}</tem:${k}>`).join('');
    return '<?xml version="1.0" encoding="utf-8"?>'
        + '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/">'
        + '<soap:Header><tem:SecuredWebServiceHeader>'
        + `<tem:KullaniciAdi>${xmlEscape(credentials.username)}</tem:KullaniciAdi><tem:Sifre>${xmlEscape(credentials.password)}</tem:Sifre>`
        + '</tem:SecuredWebServiceHeader></soap:Header>'
        + `<soap:Body><tem:${op}>${body}</tem:${op}></soap:Body></soap:Envelope>`;
}

/** <op>Result içindeki yaprak etiketleri düz bir nesneye çevirir (iç içe TalimatDetay dahil). */
function parseResult(op, xml) {
    const text = String(xml || '');
    const m = text.match(new RegExp(`<${op}Result>([\\s\\S]*?)</${op}Result>`));
    if (!m) return null;
    const out = {};
    const leaf = /<([A-Za-z0-9_]+)>([^<]*)<\/\1>|<([A-Za-z0-9_]+)\s*\/>/g;
    let t;
    while ((t = leaf.exec(m[1])) !== null) {
        if (t[1]) out[t[1]] = xmlUnescape(t[2]).trim();
        else if (t[3] && !(t[3] in out)) out[t[3]] = '';
    }
    return out;
}

async function call(op, fields, timeoutMs) {
    const c = config();
    let resp;
    try {
        resp = await axios.post(c.endpoint, buildEnvelope(op, fields, c), {
            headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `http://tempuri.org/${op}` },
            timeout: timeoutMs,
            maxRedirects: 0,
            maxContentLength: 8 * 1024 * 1024,
            responseType: 'text',
            transformResponse: [d => d],
            validateStatus: () => true
        });
    } catch (err) {
        const error = new Error(`Ziraat ${op} yanıt vermedi: ${err.message}`);
        error.code = 'ZIRAAT_NO_RESPONSE';
        error.cause = err;
        throw error;
    }
    const result = parseResult(op, resp.data);
    if (resp.status !== 200 || !result) {
        const error = new Error(`Ziraat ${op} beklenmeyen yanıt (HTTP ${resp.status}).`);
        error.code = 'ZIRAAT_BAD_RESPONSE';
        error.httpStatus = resp.status;
        throw error;
    }
    return result;
}

const toInt = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Transfer gönderir. TEK deneme yapar; çağıran zaman aşımında ASLA kör tekrar yapmamalı,
 * önce queryTransfer(ref) ile bankaya bakmalıdır.
 * Hata fırlatırsa (cevap yok / bozuk cevap) sonuç belirsizdir.
 */
async function sendTransfer({ ref, iban, name, amount }) {
    assertConfigured();
    const c = config();
    const cleanIban = String(iban || '').replace(/\s/g, '').toUpperCase();
    if (!/^TR\d{24}$/.test(cleanIban)) throw new Error('Geçerli bir TR IBAN bulunamadı.');
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Geçerli bir tutar bulunamadı.');
    if (!ref || String(ref).length > 50) throw new Error('Geçersiz transfer referansı.');
    const r = await call('EftYapV2', [
        ['gonderenMusteriNo', c.customerNo],
        ['gonderenEkNo', c.ekNo],
        ['aliciIban', cleanIban],
        ['aliciAdSoyad', String(name || '').trim().slice(0, 100)],
        ['tutar', num.toFixed(2)],
        ['musteriReferansi', ref],
        ['aciklama', c.description],
        ['odemeNedeni', c.paymentReason]
    ], SEND_TIMEOUT_MS);
    const code = toInt(r.HataKodu);
    return {
        accepted: code === 0,
        code,
        message: r.HataAciklama || '',
        dekontNo: r.DekontNumarasi || null,
        sorguNo: r.SorguNo || null,
        transferType: r.TransferTipi || null
    };
}

/** paid | returned | not_found | in_progress | unknown (saf fonksiyon) */
function classifyStatus(r) {
    if (!r) return 'unknown';
    const code = toInt(r.CevapKodu);
    if (code === NOT_FOUND_CODE) return 'not_found';
    if (r.IadeDekontNo || r.IadeMuhasebeTarihi || r.IadeMuhasebeReferansi) return 'returned';
    if (code === 0 && /gerçekleştiril|gerceklestiril/i.test(r.CevapMesaji || '') && r.DekontNo) return 'paid';
    if (code === 0) return 'in_progress';
    return 'unknown';
}

async function queryTransfer(ref) {
    assertConfigured();
    const c = config();
    const r = await call('DurumSorgulaV2', [
        ['gonderenMusteriNo', c.customerNo],
        ['gonderenEkNo', c.ekNo],
        ['musteriReferansi', ref]
    ], QUERY_TIMEOUT_MS);
    return {
        state: classifyStatus(r),
        code: toInt(r.CevapKodu),
        message: r.CevapMesaji || '',
        dekontNo: r.DekontNo || null,
        muhasebeRef: r.MuhasebeReferansi || null,
        amount: toInt(r.Tutar),
        transferType: r.TalimatTipi || null,
        sorguNo: r.SorguReferansi || null,
        returnDekontNo: r.IadeDekontNo || null
    };
}

async function getReceipt(ref) {
    assertConfigured();
    const c = config();
    const r = await call('SorgulaParaTransferDekont', [
        ['musteriNo', c.customerNo],
        ['ekNo', c.ekNo],
        ['musteriReferansi', ref]
    ], QUERY_TIMEOUT_MS);
    const code = toInt(r.HataKodu);
    const pdfBase64 = r.DekontBase64 || '';
    return {
        ok: code === 0 && pdfBase64.length > 0,
        code,
        message: r.HataAciklama || '',
        pdfBase64,
        dekontNo: r.DekontNumarasi || null,
        processedAt: r.IslemZamani || null
    };
}

function transferTypeLabel(type) {
    return TRANSFER_TYPES[type] || type || '';
}

/** Durum kodunu payment_logs.bank_status_code alanına yazılacak kısa forma çevirir. */
function statusCode(code) {
    return code == null ? null : `Z${code}`;
}

module.exports = {
    isActive, isConfigured, assertConfigured,
    sendTransfer, queryTransfer, getReceipt,
    classifyStatus, transferTypeLabel, statusCode,
    NOT_FOUND_CODE,
    _test: { buildEnvelope, parseResult, xmlEscape }
};
