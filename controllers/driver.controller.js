const withdrawalSafety = require('../services/withdrawalSafetyService');
const crypto = require('crypto');
const path = require('path');
const fsSync = require('fs');

const config = require('../config');
const db = require('../db');
const dbCampaigns = require('../db/campaigns');
const dbDriverBankAccounts = require('../db/driverBankAccounts');
const dbPaymentLogs = require('../db/paymentLogs');

const yandexFleetApi = require('../services/yandexFleetApi');
const leaderboardService = require('../services/leaderboardService');
const authService = require('../services/authService');
const paymentService = require('../services/paymentService');
const { createLogger } = require('../services/logger');

const { sessionParkPartnerId } = require('../middlewares/auth.middleware');

const WITHDRAW_FEE_TL = 5;
const WITHDRAW_COOLDOWN_MS = 10 * 60 * 1000;
// Surucu basina limitler (talep edilen brut tutar, ucret dahil). Gun: Turkiye saatiyle takvim gunu.
const WITHDRAW_SINGLE_LIMIT_TL = 30000;
const WITHDRAW_DAILY_LIMIT_TL = 50000;
// Parasi cikmamis ya da geri donmus kayitlar gunluk toplama sayilmaz.
const DAILY_LIMIT_EXCLUDED_STATUSES = ['refunded', 'yandex_failed', 'bank_returned', 'failed', 'error'];
const formatTL = (v) => Number(v).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const withdrawalLogger = createLogger('WITHDRAWAL', { service: 'withdrawal-controller' });

function parkName(partnerId) {
    const resolvedId = partnerId || config.yandexFleet.partnerId;
    return config.findYandexParkByPartnerId(resolvedId)?.label || 'Bilinmeyen park';
}

exports.getTripCount = async (req, res) => {
    try {
        const { period } = req.body;
        const driverId = req.sessionDriver.id;

        const validPeriods = ['daily', 'weekly', 'monthly', 'all'];
        const selectedPeriod = validPeriods.includes(period) ? period : 'all';

        const tripCount = await leaderboardService.getDriverTripCount(
            driverId,
            selectedPeriod,
            sessionParkPartnerId(req)
        );

        res.json({
            success: true,
            period: selectedPeriod,
            tripCount: tripCount
        });
    } catch (error) {
        console.error('[DriverController] Trip count hatası:', error.message);
        res.status(500).json({ success: false, message: 'Yolculuk sayısı alınırken hata oluştu.' });
    }
};

exports.getCampaign = async (req, res) => {
    try {
        const parkPid = sessionParkPartnerId(req);
        const campaign = await dbCampaigns.getCampaign(parkPid);
        res.json({ success: true, campaign, parkPartnerId: parkPid });
    } catch (error) {
        console.error('[DriverController] Sürücü kampanya hatası:', error.message);
        res.status(500).json({ success: false, message: 'Kampanya yüklenemedi.' });
    }
};

exports.getBalance = async (req, res) => {
    try {
        const driverId = req.sessionDriver.id;
        // KULLANICI TALEBİ / OPTİMİZASYON:
        // Eskiden burada `true` (forceRefresh) vardı. Bu durum sürücü sayfaya her girdiğinde
        // Yandex'in cache'i yok sayarak tekrar sorgulanmasına ve 429 Rate Limit yemesine sebep oluyordu.
        // Artık `false` yaptık. Sürücü 2 dakikada 1 kez Yandex'e gidebilir, diğer girişlerinde cache'ten hızlıca yanıt alır.
        const balanceData = await yandexFleetApi.getDriverBalance(driverId, sessionParkPartnerId(req), false);

        if (balanceData) {
            res.json({
                success: true,
                balance: balanceData.balance,
                blockedBalance: balanceData.blockedBalance
            });
        } else {
            res.json({ success: false, message: 'Bakiye bilgisi alınamadı.' });
        }
    } catch (error) {
        console.error('[DriverController] Balance hatası:', error.message);
        res.status(500).json({ success: false, message: 'Bakiye alınırken hata oluştu.' });
    }
};

exports.getBankAccounts = async (req, res) => {
    try {
        if (!db.isConfigured()) {
            return res.status(503).json({ success: false, message: 'Veritabanı yapılandırılmamış.' });
        }
        const accounts = await dbDriverBankAccounts.getDriverBankAccounts(req.sessionDriver.id);
        res.json({ success: true, accounts });
    } catch (error) {
        console.error('[DriverController] Banka hesapları getirme hatası:', error.message);
        res.status(500).json({ success: false, message: 'Banka hesap bilgileri alınırken hata oluştu.' });
    }
};

exports.addBankAccount = async (req, res) => {
    try {
        if (!db.isConfigured()) return res.status(503).json({ success: false, message: 'Veritabanı yapılandırılmamış.' });

        const ibanRaw = req.body?.iban;
        const accountHolderNameRaw = req.body?.accountHolderName;
        const iban = dbDriverBankAccounts.normalizeIban(ibanRaw);
        const accountHolderName = String(accountHolderNameRaw || '').trim();

        if (!iban || !accountHolderName) return res.status(400).json({ success: false, message: 'IBAN ve hesap sahibinin adı soyadı zorunludur.' });
        if (!/^TR\d{24}$/.test(iban)) return res.status(400).json({ success: false, message: 'Geçerli bir TR IBAN giriniz (TR + 24 hane).' });

        const account = await dbDriverBankAccounts.addDriverBankAccount(req.sessionDriver.id, iban, accountHolderName);
        res.json({ success: true, message: 'Yeni hesap başarıyla eklendi.', account });
    } catch (error) {
        console.error('[DriverController] Banka hesabı ekleme hatası:', error.message, error);
        res.status(500).json({ success: false, message: 'Hesap bilgileri kaydedilirken hata oluştu: ' + error.message });
    }
};

exports.deleteBankAccount = async (req, res) => {
    try {
        if (!db.isConfigured()) return res.status(503).json({ success: false, message: 'Veritabanı yapılandırılmamış.' });
        const accountId = parseInt(req.params.id);
        const driverId = req.sessionDriver.id;
        const deleted = await dbDriverBankAccounts.deleteDriverBankAccount(driverId, accountId);
        if (deleted) res.json({ success: true, message: 'Banka hesabı silindi.' });
        else res.status(404).json({ success: false, message: 'Hesap bulunamadı veya silinemedi.' });
    } catch (error) {
        console.error('[DriverController] Banka hesabı silme hatası:', error.message);
        res.status(500).json({ success: false, message: 'Hesap silinirken hata oluştu.' });
    }
};

exports.withdraw = async (req, res) => {
    let client;
    const driverId = req.sessionDriver.id;
    const grossAmount = Number(req.body?.amount);
    const parkPid = sessionParkPartnerId(req);
    const tx = `wd_${crypto.randomBytes(6).toString('hex')}`;
    const startedAt = Date.now();

    withdrawalLogger.info('Para çekimi isteği alındı', {
        provider: 'internal', operation: 'validate-withdrawal', tx,
        driver: driverId, park: parkName(parkPid),
        amount: Number.isFinite(grossAmount) ? grossAmount : 'invalid', currency: 'TRY'
    });

    try {
        if (!db.isConfigured()) return res.status(503).json({ success: false, message: 'Veritabanı yapılandırılmamış.' });

        if (isNaN(grossAmount) || grossAmount <= 0) return res.status(400).json({ success: false, message: 'Geçerli bir tutar giriniz.' });
        if (grossAmount <= WITHDRAW_FEE_TL) return res.status(400).json({ success: false, message: `Çekim tutarı en az ${WITHDRAW_FEE_TL + 0.01} TL olmalıdır (${WITHDRAW_FEE_TL} TL çekim ücreti alınmaktadır).` });
        if (grossAmount > WITHDRAW_SINGLE_LIMIT_TL) return res.status(400).json({ success: false, message: `Tek seferde en fazla ${formatTL(WITHDRAW_SINGLE_LIMIT_TL)} TL çekebilirsiniz.` });

        try { await withdrawalSafety.assertAllowed(parkPid); }
        catch (err) { return res.status(503).json({ success: false, message: err.message }); }

        client = await db.pool.connect();
        await client.query('BEGIN');

        const profileRow = await client.query('SELECT last_withdraw_at FROM driver_profiles WHERE driver_id = $1 FOR UPDATE', [driverId]);
        if (profileRow.rowCount !== 1) {
            await client.query('ROLLBACK');
            client.release();
            client = null;
            return res.status(409).json({ success: false, message: 'Sürücü profili doğrulanamadı. Lütfen yeniden giriş yapın.' });
        }
        const lastWithdrawAt = profileRow.rows[0]?.last_withdraw_at ? new Date(profileRow.rows[0].last_withdraw_at).getTime() : null;

        if (lastWithdrawAt) {
            const elapsed = Date.now() - lastWithdrawAt;
            const remaining = WITHDRAW_COOLDOWN_MS - elapsed;
            if (remaining > 0) {
                await client.query('ROLLBACK');
                client.release();
                client = null;
                const nextTime = new Date(lastWithdrawAt + WITHDRAW_COOLDOWN_MS);
                const hh = String(nextTime.getHours()).padStart(2, '0');
                const mm = String(nextTime.getMinutes()).padStart(2, '0');
                return res.status(429).json({ success: false, message: `Bekleme süresi dolmadı. Tekrar çekim yapabileceğiniz saat: ${hh}:${mm}.` });
            }
        }

        // Gunluk limit: satir kilidi (FOR UPDATE) altinda hesaplanir, ayni anda gelen istekler siraya girer.
        const dailyRow = await client.query(
            `SELECT COALESCE(SUM(COALESCE(gross_amount, amount + COALESCE(fee, 0))), 0) AS total
               FROM payment_logs
              WHERE driver_id = $1
                AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul')
                AND status <> ALL($2::text[])`,
            [driverId, DAILY_LIMIT_EXCLUDED_STATUSES]
        );
        const dailyUsed = Number(dailyRow.rows[0]?.total || 0);
        if (dailyUsed + grossAmount > WITHDRAW_DAILY_LIMIT_TL + 0.001) {
            await client.query('ROLLBACK');
            client.release();
            client = null;
            const left = Math.max(0, WITHDRAW_DAILY_LIMIT_TL - dailyUsed);
            const message = left > WITHDRAW_FEE_TL
                ? `Günlük çekim limitiniz ${formatTL(WITHDRAW_DAILY_LIMIT_TL)} TL. Bugün en fazla ${formatTL(left)} TL daha çekebilirsiniz.`
                : `Günlük çekim limitiniz (${formatTL(WITHDRAW_DAILY_LIMIT_TL)} TL) doldu. Yarın tekrar çekim yapabilirsiniz.`;
            return res.status(400).json({ success: false, message });
        }

        await client.query(`UPDATE driver_profiles SET last_withdraw_at = NOW(), updated_at = NOW() WHERE driver_id = $1`, [driverId]);
        await client.query('COMMIT');
        client.release();
        client = null;

        // Çekim öncesi taze bakiye kontrolü yap
        const yandexBalance = await yandexFleetApi.getDriverBalance(driverId, parkPid, true);
        const withdrawable = parseFloat(yandexBalance?.balance || 0);

        if (grossAmount > withdrawable + 0.01) {
            await db.query('UPDATE driver_profiles SET last_withdraw_at = $1 WHERE driver_id = $2', [profileRow.rows[0]?.last_withdraw_at || null, driverId]);
            return res.status(400).json({ success: false, message: `Yetersiz bakiye. Çekilebilir tutarınız (${withdrawable.toFixed(2).replace('.', ',')} TL) talep edilen tutardan düşük.` });
        }

        const netAmount = parseFloat((grossAmount - WITHDRAW_FEE_TL).toFixed(2));
        const bankAccountId = req.body?.bankAccountId;
        let account = null;

        if (bankAccountId) {
            const accRes = await db.query('SELECT iban, account_holder_name FROM driver_bank_accounts WHERE id = $1 AND driver_id = $2', [bankAccountId, driverId]);
            if (accRes.rows.length > 0) account = { iban: accRes.rows[0].iban, accountHolderName: accRes.rows[0].account_holder_name };
        } else {
            const accounts = await dbDriverBankAccounts.getDriverBankAccounts(driverId);
            if (accounts.length > 0) account = accounts[0];
        }
        
        if (!account || !account.iban || !account.accountHolderName) {
            await db.query('UPDATE driver_profiles SET last_withdraw_at = $1 WHERE driver_id = $2', [profileRow.rows[0]?.last_withdraw_at || null, driverId]);
            return res.status(400).json({ success: false, message: 'Geçerli bir banka hesabı seçilmedi.' });
        }

        const nameParts = account.accountHolderName.trim().split(/\s+/);
        const beneficiarySurname = nameParts.length > 1 ? nameParts.slice(1).join(' ') : nameParts[0];
        const beneficiaryName = nameParts[0];

        // Recheck persisted state immediately before money movement.
        try { await withdrawalSafety.assertAllowed(parkPid); }
        catch (err) {
            await db.query('UPDATE driver_profiles SET last_withdraw_at = $1 WHERE driver_id = $2', [profileRow.rows[0]?.last_withdraw_at || null, driverId]);
            return res.status(503).json({ success: false, message: err.message });
        }
        // Havuz (Uption) bakiyesi islem tutarini karsiliyor mu? Karsilamiyorsa hic istek atma (TR000 olusmasin).
        try { await withdrawalSafety.assertSufficientBalance(netAmount); }
        catch (err) {
            await db.query('UPDATE driver_profiles SET last_withdraw_at = $1 WHERE driver_id = $2', [profileRow.rows[0]?.last_withdraw_at || null, driverId]);
            return res.status(err.status || 503).json({ success: false, message: err.message });
        }
        const result = await paymentService.sendPayment({
            driverId, beneficiaryName, beneficiarySurname, beneficiaryIban: account.iban, amount: netAmount,
            yandexAmount: grossAmount, parkPartnerId: parkPid, transactionId: tx
        });

        if (result.processing) {
            withdrawalLogger.info('Para çekimi Yandex onayı bekliyor', {
                provider: 'Yandex-Fleet', operation: 'withdrawal', tx,
                driver: driverId, result: 'yandex_pending', amount: netAmount, currency: 'TRY'
            });
            return res.status(202).json({
                success: true,
                processing: true,
                message: 'Para çekimi Yandex tarafından işleniyor. Sonuç arka planda kontrol edilecek.',
                netAmount,
                grossAmount,
                transactionId: tx
            });
        }

        withdrawalSafety.checkBalance(true).catch(err => console.error('[WithdrawalSafety] Ödeme sonrası kontrol:', err.message));

        // Çekim başarılı oldu: Çekilen tutar sonrası kalan bakiye hesaplanır ve Yandex API gecikmesine karşı 15 dakika boyunca kilitlenir
        const remainingBalance = Math.max(0, withdrawable - grossAmount);
        yandexFleetApi.invalidateBalanceCache(driverId, parkPid, remainingBalance);

        const nextWithdrawTime = new Date(Date.now() + WITHDRAW_COOLDOWN_MS);
        withdrawalLogger.info('Para çekimi isteği tamamlandı', {
            provider: 'UPT', operation: 'withdrawal', tx,
            driver: driverId, result: 'pending_bank',
            amount: netAmount, currency: 'TRY', durationMs: Date.now() - startedAt
        });
        res.json({
            success: true, message: `${netAmount.toFixed(2).replace('.', ',')} TL tutarındaki para çekiminiz bankaya iletildi. Banka sonucu takip ediliyor.`,
            netAmount, grossAmount, transactionId: tx, tuRefNumber: result.tuRefNumber,
            warning: result.warning || null, nextWithdrawAt: nextWithdrawTime.toISOString()
        });

    } catch (error) {
        if (client) { await client.query('ROLLBACK'); client.release(); }
        withdrawalLogger.error('Para çekimi isteği başarısız', {
            provider: 'internal', operation: 'withdrawal', tx,
            driver: driverId, result: 'failed', reason: error.message,
            durationMs: Date.now() - startedAt
        }, error);
        res.status(500).json({ success: false, transactionId: tx, message: error.message || 'Para çekimi sırasında hata oluştu.' });
    }
};

exports.getWithdrawStatus = async (req, res) => {
    try {
        const state = await withdrawalSafety.getState();
        if (state.cities.includes(sessionParkPartnerId(req))) {
            return res.json({ success: true, canWithdraw: false, suspended: true, message: 'Şehrinizde para çekimi askıya alınmıştır. Yönetici onayı bekleniyor.' });
        }
        const driverId = req.sessionDriver.id;
        if (!db.isConfigured()) return res.json({ success: true, canWithdraw: true, cooldownUntil: null, minutesLeft: 0 });
        const profileRow = await db.query('SELECT last_withdraw_at FROM driver_profiles WHERE driver_id = $1', [driverId]);
        const lastWithdrawAt = profileRow.rows[0]?.last_withdraw_at ? new Date(profileRow.rows[0].last_withdraw_at).getTime() : null;

        if (!lastWithdrawAt) return res.json({ success: true, canWithdraw: true, cooldownUntil: null, hoursLeft: 0 });
        const elapsed = Date.now() - lastWithdrawAt;
        const remaining = WITHDRAW_COOLDOWN_MS - elapsed;
        if (remaining <= 0) return res.json({ success: true, canWithdraw: true, cooldownUntil: null, minutesLeft: 0 });
        const minutesLeft = Math.ceil(remaining / (1000 * 60));
        return res.json({ success: true, canWithdraw: false, cooldownUntil: new Date(lastWithdrawAt + WITHDRAW_COOLDOWN_MS).toISOString(), minutesLeft });
    } catch (err) {
        console.error('[DriverController] Withdraw status hatası:', err.message);
        return res.status(503).json({ success: false, canWithdraw: false, message: 'Çekim durumu doğrulanamadı.' });
    }
};

exports.getWithdrawHistory = async (req, res) => {
    try {
        if (!db.isConfigured()) return res.status(503).json({ success: false, message: 'Veritabanı yapılandırılmamış.' });
        const logs = await dbPaymentLogs.getDriverPaymentLogs(req.sessionDriver.id);
        res.json({ success: true, logs });
    } catch (error) {
        console.error('[DriverController] Çekim geçmişi getirme hatası:', error.message);
        res.status(500).json({ success: false, message: 'Çekim geçmişi alınırken hata oluştu.' });
    }
};

exports.getLeaderboard = async (req, res) => {
    try {
        const driverId = req.sessionDriver.id;
        const { from, to } = req.query;

        if (!from || !to) return res.status(400).json({ success: false, message: 'Başlangıç ve bitiş tarihi gereklidir (from, to).' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ success: false, message: 'Tarih formatı YYYY-MM-DD olmalıdır.' });

        const startDate = new Date(from);
        const endDate = new Date(to);
        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) return res.status(400).json({ success: false, message: 'Geçersiz tarih.' });
        if (startDate > endDate) return res.status(400).json({ success: false, message: 'Başlangıç tarihi bitiş tarihinden sonra olamaz.' });
        const diffDays = Math.ceil((endDate - startDate) / (1000 * 60 * 60 * 24));
        if (diffDays > 31) return res.status(400).json({ success: false, message: 'En fazla 1 aylık (31 gün) dönem seçebilirsiniz.' });

        const data = await leaderboardService.getLeaderboard(from, to, { adminView: false, parkPartnerId: sessionParkPartnerId(req) });
        const { drivers, totalDrivers, totalOrders, periodLabel } = data;

        const top30 = drivers.slice(0, 30).map(d => ({ id: d.id, initials: d.initials, tripCount: d.tripCount, rank: d.rank }));
        let currentUser = null;
        const found = drivers.find(d => d.id === driverId);
        if (found) {
            if (found.rank > 30) currentUser = { id: found.id, initials: found.initials, tripCount: found.tripCount, rank: found.rank };
        } else {
            currentUser = { id: driverId, initials: '?', tripCount: 0, rank: drivers.length + 1 };
        }

        res.json({ success: true, leaderboard: top30, currentUser, totalDrivers, totalOrders: totalOrders || 0, periodLabel: periodLabel || '', syncedAt: data.syncedAt });
    } catch (error) {
        console.error('[DriverController] Leaderboard hatası:', error.message);
        res.status(500).json({ success: false, message: 'Sıralama tablosu yüklenirken hata oluştu.' });
    }
};

exports.checkPlate = async (req, res) => {
    try {
        const { plate } = req.body;
        if (!plate || typeof plate !== 'string') return res.status(400).json({ success: false, message: 'Plaka numarası gereklidir.' });
        const trimmed = plate.trim().toUpperCase();
        if (trimmed.length < 3) return res.status(400).json({ success: false, message: 'Geçerli bir plaka numarası giriniz.' });

        const car = await yandexFleetApi.findCarByPlate(trimmed, sessionParkPartnerId(req));
        if (car) {
            res.json({ success: true, found: true, car: { id: car.id, brand: car.brand, model: car.model, year: car.year, number: car.number } });
        } else {
            res.json({ success: true, found: false, car: null });
        }
    } catch (error) {
        console.error('[DriverController] Plaka kontrol hatası:', error.message);
        res.status(500).json({ success: false, message: error.message || 'Plaka kontrol edilirken hata oluştu.' });
    }
};

exports.changeCar = async (req, res) => {
    try {
        const { plate, carId, brand, model, year } = req.body;
        const driverId = req.sessionDriver.id;
        const trimmedPlate = (plate || '').trim().toUpperCase();
        if (trimmedPlate.length < 3) return res.status(400).json({ success: false, message: 'Geçerli bir plaka numarası giriniz.' });
        const parkPid = sessionParkPartnerId(req);

        if (carId) {
            await yandexFleetApi.bindCarToDriver(driverId, carId, parkPid);
            let car = null;
            try { car = await yandexFleetApi.findCarByPlate(trimmedPlate, parkPid); } catch (e) { }
            const carInfo = car ? { id: car.id || carId, brand: car.brand || brand || '', model: car.model || model || '', year: car.year || year || '', number: car.number || trimmedPlate } : { id: carId, brand: brand || '', model: model || '', year: year || '', number: trimmedPlate };
            
            if (db.isConfigured()) {
                const carText = carInfo.number
                    ? `${carInfo.brand || ''} ${carInfo.model || ''} (${carInfo.year || ''}) - Plaka: ${carInfo.number}`
                    : 'Araç atanmamış';
                await db.query(
                    `UPDATE driver_profiles 
                     SET car_id = $1, car_number = $2, car_name = $3, updated_at = NOW() 
                     WHERE driver_id = $4`,
                    [carInfo.id, carInfo.number, carText, driverId]
                ).catch(err => console.error('[DB] Araç güncelleme hatası (changeCar):', err.message));
            }

            res.json({ success: true, message: 'Araç başarıyla değiştirildi.', car: carInfo });
        } else {
            if (!brand || !model || !year) return res.status(400).json({ success: false, message: 'Yeni araç için marka, model ve yıl gereklidir.' });
            const result = await yandexFleetApi.createCarAndBind(trimmedPlate, brand, model, year, driverId, parkPid);
            const carInfo = { id: result.vehicleId, brand: result.brand, model: result.model, year: result.year, number: result.plate };

            if (db.isConfigured()) {
                const carText = carInfo.number
                    ? `${carInfo.brand || ''} ${carInfo.model || ''} (${carInfo.year || ''}) - Plaka: ${carInfo.number}`
                    : 'Araç atanmamış';
                await db.query(
                    `UPDATE driver_profiles 
                     SET car_id = $1, car_number = $2, car_name = $3, updated_at = NOW() 
                     WHERE driver_id = $4`,
                    [carInfo.id, carInfo.number, carText, driverId]
                ).catch(err => console.error('[DB] Araç güncelleme hatası (createCarAndBind):', err.message));
            }

            res.json({ success: true, message: 'Yeni araç kaydedildi ve size atandı.', car: carInfo });
        }
    } catch (error) {
        console.error('[DriverController] Araç değiştirme hatası:', error.message);
        res.status(500).json({ success: false, message: error.message || 'Araç değiştirilirken hata oluştu.' });
    }
};

let cachedCarBrandsPayload = null;
exports.getCarBrands = (req, res) => {
    if (cachedCarBrandsPayload) return res.json(cachedCarBrandsPayload);
    const refPath = path.join(__dirname, '../data', 'yandexVehicleReference.json');
    try {
        if (fsSync.existsSync(refPath)) {
            const raw = JSON.parse(fsSync.readFileSync(refPath, 'utf8'));
            if (raw.brandsWithModels && Array.isArray(raw.brandsWithModels) && raw.brandsWithModels.length > 0) {
                const brands = raw.brandsWithModels.map(b => b.brand);
                cachedCarBrandsPayload = { success: true, brands, brandsWithModels: raw.brandsWithModels };
                return res.json(cachedCarBrandsPayload);
            }
        }
    } catch (e) {
        console.error('[DriverController] yandexVehicleReference.json okunamadı:', e.message);
    }
    res.json({ success: false, message: 'Araç marka/model listesi yüklenemedi. Sunucuda data/yandexVehicleReference.json dosyası olmalı ve brandsWithModels dolu olmalı.', brands: [], brandsWithModels: [] });
};
