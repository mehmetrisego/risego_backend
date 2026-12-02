'use strict';
/**
 * services/ziraatAlertService.js
 *
 * Ziraat "hesap bakiyesi yetersiz" (EftYapV2 HataKodu 25) reddinde yöneticilere SMS.
 * Ziraat'te bakiye sorgusu olmadığı için bakiyenin bittiği bu redlerden anlaşılır.
 * Aynı dönemdeki redler için 30 dakikada en fazla bir SMS gönderilir.
 * Numaralar: ZIRAAT_LOW_BALANCE_ALERT_PHONES (virgülle ayrılmış).
 */

const netgsm = require('./netgsmService');
const { createLogger } = require('./logger');

const logger = createLogger('WITHDRAWAL', { service: 'ziraat-alert-service' });

const INSUFFICIENT_BALANCE_CODE = 25;
const COOLDOWN_MS = 30 * 60 * 1000;
let lastSentAt = -Infinity; // ilk ret her zaman SMS gönderir
let suppressed = 0;

function alertPhones() {
    return String(process.env.ZIRAAT_LOW_BALANCE_ALERT_PHONES || '')
        .split(',').map(p => p.trim()).filter(Boolean);
}

function buildMessage(amount, extraRejections) {
    const tl = Number(amount);
    const amountText = Number.isFinite(tl) ? `${tl.toFixed(0)} TL` : '-';
    let msg = `RiseGo: Ziraat hesabinda bakiye yetersiz, surucu cekimleri reddediliyor (son talep ${amountText}`
        + `${extraRejections > 0 ? `, +${extraRejections} red daha` : ''}). Hesaba para yatirilmali.`;
    if (msg.length > 160) msg = msg.slice(0, 157) + '...';
    return msg;
}

/** Ret yetersiz bakiye ise (kod 25) yöneticilere SMS gönderir; çekimi bekletmemek için hata fırlatmaz. */
async function notifyIfInsufficientBalance({ code, amount, tx, now = Date.now() }) {
    if (Number(code) !== INSUFFICIENT_BALANCE_CODE) return { sent: false, reason: 'not_insufficient' };
    logger.error('Ziraat hesap bakiyesi yetersiz; çekim reddedildi', {
        provider: 'Ziraat', operation: 'create-transfer', tx, bankCode: code, amount: Number(amount), currency: 'TRY'
    }, undefined, { dedupe: false });
    if (now - lastSentAt < COOLDOWN_MS) { suppressed++; return { sent: false, reason: 'cooldown' }; }
    const phones = alertPhones();
    if (!phones.length) return { sent: false, reason: 'no_phones' };
    lastSentAt = now;
    const msg = buildMessage(amount, suppressed);
    suppressed = 0;
    let delivered = 0;
    for (const phone of phones) {
        try {
            const r = await netgsm.sendOtpSms(phone, msg);
            if (r.success) delivered++;
            else logger.error('Bakiye yetersiz SMS gönderilemedi', { operation: 'low-balance-sms', reason: r.error }, undefined, { dedupe: false });
        } catch (e) {
            logger.error('Bakiye yetersiz SMS hatası', { operation: 'low-balance-sms', reason: e.message }, e, { dedupe: false });
        }
    }
    return { sent: delivered > 0, delivered, phones: phones.length };
}

module.exports = {
    notifyIfInsufficientBalance, INSUFFICIENT_BALANCE_CODE,
    _test: { buildMessage, reset: () => { lastSentAt = -Infinity; suppressed = 0; } }
};
