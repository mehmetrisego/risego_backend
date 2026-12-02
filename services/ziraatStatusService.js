'use strict';
/**
 * services/ziraatStatusService.js
 *
 * Ziraat ile gönderilen çekimlerin takibi (her dakika):
 *   pending_bank              -> DurumSorgulaV2: gerçekleşti ise success, iade ise Yandex iadesi
 *   bank_unknown / bank_starting (>5 dk) -> sonucu belirsiz: bankada varsa sonucu işlenir;
 *                                bankada yoksa 1/4/8. dakikada tekrar bakılır, sonra admin kararı.
 *                                ASLA otomatik yeniden gönderim veya iade yapılmaz.
 *   success / admin_resolved (son 3 gün, 30 dk'da bir) -> sonradan geri dönen EFT var mı?
 */

const config = require('../config');
const db = require('../db');
const ziraat = require('./ziraatService');
const netgsm = require('./netgsmService');
const { createLogger } = require('./logger');

const logger = createLogger('WITHDRAWAL', { service: 'ziraat-status-service' });

const UNKNOWN_CHECK_OFFSETS_MIN = [1, 4, 8];
const MAX_UNKNOWN_CHECKS = UNKNOWN_CHECK_OFFSETS_MIN.length;
const ALERT_PHONE = config.alerts?.phone || '';
const BATCH = 25;
let running = false;

function bankRef(row) {
    return row.upt_correspondent_ref || row.transaction_id;
}

/**
 * Banka durumuna göre yapılacak işi seçer (saf fonksiyon).
 * @returns {{ action: 'success'|'refund'|'pending'|'wait'|'count_missing'|'escalate'|'none', reason?: string }}
 */
function nextAction(row, state, now = Date.now()) {
    const active = ['pending_bank', 'bank_unknown', 'bank_starting'].includes(row.status);
    if (state === 'returned') return row.yandex_refund_at ? { action: 'none' } : { action: 'refund' };
    if (!active) return { action: 'none' };
    if (state === 'paid') return { action: 'success' };
    if (state === 'not_found' && row.status !== 'pending_bank') {
        const count = Number(row.bank_retry_count || 0);
        if (count >= MAX_UNKNOWN_CHECKS) return { action: 'escalate', reason: 'Bankada transfer bulunamadı' };
        const startedAt = new Date(row.bank_started_at || row.created_at).getTime();
        const dueAt = startedAt + UNKNOWN_CHECK_OFFSETS_MIN[count] * 60000;
        return now >= dueAt ? { action: 'count_missing' } : { action: 'wait' };
    }
    // Belirsiz kayıt bankada bulundu ve işleniyor: artık belirsiz değil.
    if (state === 'in_progress' && row.status !== 'pending_bank') return { action: 'pending' };
    return { action: 'wait' };
}

async function saveCheck(row, st) {
    await db.query(
        `UPDATE payment_logs
            SET bank_status_code = $2, bank_status_checked_at = NOW(),
                bank_dekont_no = COALESCE($3, bank_dekont_no), bank_muhasebe_ref = COALESCE($4, bank_muhasebe_ref),
                bank_transfer_type = COALESCE($5, bank_transfer_type), bank_sorgu_no = COALESCE($6, bank_sorgu_no)
          WHERE id = $1`,
        [row.id, ziraat.statusCode(st.code), st.dekontNo, st.muhasebeRef, st.transferType, st.sorguNo]
    );
}

async function refund(row, st) {
    // Döngüsel bağımlılığı önlemek için geç yüklenir (paymentService -> ziraatService).
    const paymentService = require('./paymentService');
    const tx = row.transaction_id || `wd-db-${row.id}`;
    const claimed = await db.query(
        `UPDATE payment_logs SET bank_status_checked_at = NOW() WHERE id = $1 AND yandex_refund_at IS NULL
           AND status NOT IN ('refunded', 'admin_processing', 'bank_returned') RETURNING id`,
        [row.id]
    );
    if (!claimed.rowCount) return;
    // Uption iadesiyle aynı belirteç: aynı iade iki kez yüklenmez.
    const { stableRefundToken } = require('./uptStatusService');
    let ok = false;
    for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
        try {
            await paymentService.deductYandexBalance(row.driver_id, Number(row.gross_amount), row.park_partner_id,
                'İADE: Banka transferi geri döndü', { tx, idempotencyToken: stableRefundToken(tx) });
            ok = true;
        } catch (e) {
            logger.error('Geri dönen transfer Yandex bakiyesine yüklenemedi', {
                provider: 'Yandex-Fleet', operation: 'refund-balance', tx, attempt: `${attempt}/3`, reason: e.message
            }, e);
            if (attempt < 3) await new Promise(r => setTimeout(r, 2000));
        }
    }
    const message = `Banka iadesi — transfer geri döndü (iade dekont ${st.returnDekontNo || '-'})`;
    await db.query(
        `UPDATE payment_logs
            SET status = $2, error_message = $3, yandex_refund_at = $4, updated_at = NOW()
          WHERE id = $1`,
        [row.id, ok ? 'bank_returned' : 'bank_returned_refund_pending',
            ok ? message : `KRİTİK — YANDEX İADESİ BAŞARISIZ — ${message}`, ok ? new Date() : null]
    );
    logger.warn('Ziraat transferi geri döndü', {
        provider: 'Ziraat', operation: 'query-transfer-status', tx, driver: row.driver_id,
        result: ok ? 'bank_returned' : 'bank_returned_refund_pending', amount: Number(row.gross_amount), currency: 'TRY'
    }, { dedupe: false });
}

async function sendReviewAlert(rows) {
    if (!ALERT_PHONE || rows.length === 0) return;
    const total = rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    let msg = `RiseGo: ${rows.length} cekimin banka sonucu belirsiz, admin karari bekliyor. Toplam ~${total.toFixed(0)} TL.`;
    if (msg.length > 160) msg = msg.slice(0, 157) + '...';
    try {
        const r = await netgsm.sendOtpSms(ALERT_PHONE, msg);
        if (!r.success) logger.error('Admin karari alarmi SMS gonderilemedi', { operation: 'admin-review-sms', reason: r.error }, undefined, { dedupe: false });
    } catch (e) {
        logger.error('Admin karari alarmi SMS hatasi', { operation: 'admin-review-sms', reason: e.message }, e, { dedupe: false });
    }
}

async function processRow(row, escalated) {
    const st = await ziraat.queryTransfer(bankRef(row));
    await saveCheck(row, st);
    const { action, reason } = nextAction(row, st.state);
    const tx = row.transaction_id;
    if (action === 'success') {
        await db.query(
            `UPDATE payment_logs SET status = 'success', updated_at = NOW()
              WHERE id = $1 AND status IN ('pending_bank', 'bank_unknown', 'bank_starting')`,
            [row.id]
        );
        logger.info('Para çekimi banka tarafından tamamlandı', {
            provider: 'Ziraat', operation: 'query-transfer-status', tx, driver: row.driver_id,
            result: 'success', bankRef: st.dekontNo, amount: Number(row.amount), currency: 'TRY'
        });
    } else if (action === 'pending') {
        await db.query(
            `UPDATE payment_logs SET status = 'pending_bank', updated_at = NOW()
              WHERE id = $1 AND status IN ('bank_unknown', 'bank_starting')`,
            [row.id]
        );
    } else if (action === 'refund') {
        await refund(row, st);
    } else if (action === 'count_missing') {
        const n = Number(row.bank_retry_count || 0) + 1;
        await db.query(
            `UPDATE payment_logs SET bank_retry_count = $2, bank_retry_last_at = NOW(), bank_retry_last_result = $3, updated_at = NOW()
              WHERE id = $1 AND bank_retry_count = $4`,
            [row.id, n, `${n}/${MAX_UNKNOWN_CHECKS}: Bankada transfer bulunamadı (Ziraat kod ${st.code})`, Number(row.bank_retry_count || 0)]
        );
    } else if (action === 'escalate') {
        const res = await db.query(
            `UPDATE payment_logs
                SET admin_previous_status = status, status = 'admin_review',
                    bank_retry_last_result = COALESCE(bank_retry_last_result, '') || $2, updated_at = NOW()
              WHERE id = $1 AND status IN ('bank_unknown', 'bank_starting')`,
            [row.id, ` → Admin kararına yönlendirildi (${reason})`]
        );
        if (res.rowCount) {
            escalated.push(row);
            logger.error('Banka sonucu belirsiz kaldı; admin kararı bekleniyor', {
                provider: 'Ziraat', operation: 'bank-unknown-escalate', tx, driver: row.driver_id,
                result: 'admin_review', reason, amount: Number(row.amount), currency: 'TRY'
            }, undefined, { dedupe: false });
        }
    } else if (st.state === 'unknown') {
        logger.warn('Ziraat durum sorgusu tanınmayan cevap döndü', {
            provider: 'Ziraat', operation: 'query-transfer-status', tx, bankCode: st.code, reason: st.message.slice(0, 200)
        });
    }
}

async function runZiraatChecks() {
    if (running || !db.isConfigured() || !ziraat.isConfigured()) return;
    running = true;
    const escalated = [];
    try {
        const rows = (await db.query(
            `SELECT * FROM payment_logs
              WHERE bank_provider = 'ziraat'
                AND (status IN ('pending_bank', 'bank_unknown')
                     OR (status = 'bank_starting' AND COALESCE(bank_started_at, created_at) < NOW() - INTERVAL '5 minutes'))
                AND (bank_status_checked_at IS NULL OR bank_status_checked_at < NOW() -
                     CASE WHEN created_at > NOW() - INTERVAL '1 hour' THEN INTERVAL '50 seconds' ELSE INTERVAL '10 minutes' END)
              ORDER BY bank_status_checked_at ASC NULLS FIRST, created_at ASC
              LIMIT ${BATCH}`
        )).rows;
        const late = (await db.query(
            `SELECT * FROM payment_logs
              WHERE bank_provider = 'ziraat' AND yandex_refund_at IS NULL
                AND (status = 'success' OR (status = 'admin_resolved' AND admin_decision = 'send'))
                AND created_at > NOW() - INTERVAL '3 days'
                AND (bank_status_checked_at IS NULL OR bank_status_checked_at < NOW() - INTERVAL '30 minutes')
              ORDER BY bank_status_checked_at ASC NULLS FIRST
              LIMIT 10`
        )).rows;
        for (const row of [...rows, ...late]) {
            try {
                await processRow(row, escalated);
            } catch (error) {
                await db.query('UPDATE payment_logs SET bank_status_checked_at = NOW() WHERE id = $1', [row.id]).catch(() => {});
                logger.error('Ziraat durum kontrolü başarısız', {
                    provider: 'Ziraat', operation: 'query-transfer-status', tx: row.transaction_id, reason: error.message
                }, error);
            }
            await new Promise(r => setTimeout(r, 200));
        }
        await sendReviewAlert(escalated);
    } catch (error) {
        logger.error('Ziraat takip döngüsü hatası', { provider: 'Ziraat', operation: 'check-pending', reason: error.message }, error);
    } finally {
        running = false;
    }
}

module.exports = { runZiraatChecks, nextAction, UNKNOWN_CHECK_OFFSETS_MIN };
