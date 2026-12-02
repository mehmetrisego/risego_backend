-- Ziraat NKY entegrasyonu: kaydin hangi bankayla gonderildigi ve Ziraat transfer bilgileri.
-- bank_provider NULL = eski Uption kaydi.
ALTER TABLE payment_logs
    ADD COLUMN IF NOT EXISTS bank_provider VARCHAR(16),
    ADD COLUMN IF NOT EXISTS bank_dekont_no VARCHAR(64),
    ADD COLUMN IF NOT EXISTS bank_sorgu_no VARCHAR(64),
    ADD COLUMN IF NOT EXISTS bank_transfer_type VARCHAR(8),
    ADD COLUMN IF NOT EXISTS bank_muhasebe_ref VARCHAR(64),
    ADD COLUMN IF NOT EXISTS bank_error_code VARCHAR(16);

CREATE INDEX IF NOT EXISTS idx_payment_logs_ziraat_active
    ON payment_logs (bank_status_checked_at NULLS FIRST)
    WHERE bank_provider = 'ziraat' AND status IN ('pending_bank', 'bank_unknown', 'bank_starting');
