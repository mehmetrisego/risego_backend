'use strict';

const db = require('./index');

/**
 * Sürücünün tüm para çekme geçmişini döner
 * @param {string} driverId - Yandex sürücü ID
 * @param {number} limit - Maksimum kayıt sayısı
 */
async function getDriverPaymentLogs(driverId, limit = 50) {
    if (!db.isConfigured()) return [];
    
    try {
        const result = await db.query(
            `SELECT 
                id, 
                beneficiary_name, 
                beneficiary_iban, 
                amount, 
                gross_amount, 
                status, 
                -- Ziraat reddinde bankanın mesajı (ör. "Hesap bakiyesi yetersiz") sürücüye gösterilmez.
                CASE WHEN bank_provider = 'ziraat' AND status = 'refunded'
                          THEN 'Banka transferi gerçekleştirilemedi; tutar bakiyenize iade edildi.'
                     WHEN bank_provider = 'ziraat' AND status = 'error'
                          THEN 'Banka transferi gerçekleştirilemedi; iade işlemi inceleniyor.'
                     ELSE error_message END AS error_message,
                bank_status_code,
                admin_decision,
                created_at,
                updated_at,
                yandex_refund_at
             FROM payment_logs 
             WHERE driver_id = $1 
             ORDER BY created_at DESC 
             LIMIT $2`,
            [driverId, limit]
        );
        return result.rows;
    } catch (err) {
        console.error('[db/paymentLogs] getDriverPaymentLogs hatası:', err.message);
        throw err;
    }
}

module.exports = {
    getDriverPaymentLogs
};
