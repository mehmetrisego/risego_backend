-- Surucu profil tam denetimi offset yerine updated_at imleciyle ilerler
-- (Yandex driver-profiles/list offset>0 isteklerini 429 ile reddediyor).
ALTER TABLE driver_profile_sync_state
    ADD COLUMN IF NOT EXISTS reconciliation_cursor TEXT;

UPDATE driver_profile_sync_state SET reconciliation_offset = 0;
