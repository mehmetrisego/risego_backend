const config = require('../config');
const withdrawalSafety = require('../services/withdrawalSafetyService');
const leaderboardService = require('../services/leaderboardService');
const uptStatusService   = require('../services/uptStatusService');
const bankRetryService   = require('../services/bankRetryService');
const ziraatStatusService = require('../services/ziraatStatusService');
const driverProfileSyncService = require('../services/driverProfileSyncService');
const yandexTransactionReconciliationService = require('../services/yandexTransactionReconciliationService');

// Gündüz periyodik delta sync ayarları (eksik yolculukları gün içinde telafi eder)
const DAYTIME_DELTA_ENABLED = String(process.env.YANDEX_DELTA_DAYTIME_ENABLED || 'true').toLowerCase() !== 'false';
const DAYTIME_DELTA_INTERVAL_MS = Math.max(10 * 60 * 1000, Number(process.env.YANDEX_DELTA_INTERVAL_MIN || 60) * 60 * 1000);

// Sürücü profil senkronu: yeni sürücüleri ekler, ayrılanların durumunu günceller.
// Çekimi engellemez; her çalışma kısa bir zaman bütçesiyle sınırlıdır.
const PROFILE_SYNC_INTERVAL_MS = Math.max(10 * 60 * 1000, Number(process.env.DRIVER_SYNC_INTERVAL_MIN || 60) * 60 * 1000);
const PROFILE_SYNC_BUDGET_MS = 10 * 60 * 1000;

let _balanceGuardTimer = null;
let _balanceGuardRunning = false;
let _paymentCheckRunning = false;
let _paymentInitialTimer = null;

async function checkWithdrawalSafety() {
    if (_balanceGuardRunning) return;
    _balanceGuardRunning = true;
    try { await withdrawalSafety.checkBalance(true); }
    catch (err) { console.error('[WithdrawalSafety] Bakiye kontrolü başarısız:', err.message); }
    finally { _balanceGuardRunning = false; }
}

async function _runPaymentChecks(source) {
    if (_paymentCheckRunning) {
        console.warn(`[CronManager] UptStatus ${source} çalışması atlandı; önceki çalışma hâlâ devam ediyor.`);
        return;
    }

    _paymentCheckRunning = true;
    try {
        await yandexTransactionReconciliationService.reconcilePendingTransactions();
        await uptStatusService.checkPendingPayments();
        await uptStatusService.syncRefundsFromBank();
    } catch (err) {
        console.error(`[CronManager] UptStatus ${source} hatası:`, err.message);
    } finally {
        _paymentCheckRunning = false;
    }
}

let _deltaCron = null;
let _daytimeDeltaRunning = false;
async function _runDaytimeDelta() {
    if (_daytimeDeltaRunning) return;
    _daytimeDeltaRunning = true;
    try {
        console.log('[CronManager] Gündüz delta sync tetiklendi.');
        await leaderboardService.runNightlySync();
    } catch (err) {
        console.error('[CronManager] Gündüz delta sync hatası:', err.message);
    } finally {
        _daytimeDeltaRunning = false;
    }
}

let _reconcileFastRunning = false;
async function _runFastReconcile() {
    if (_reconcileFastRunning) return;
    _reconcileFastRunning = true;
    try {
        await yandexTransactionReconciliationService.reconcilePendingTransactions();
    } catch (err) {
        console.error('[CronManager] Hizli Yandex reconcile hatasi:', err.message);
    } finally {
        _reconcileFastRunning = false;
    }
}

let _profileSyncTimer = null;
let _profileSyncInitialTimer = null;
let _profileSyncRunning = false;

async function _runProfileSync() {
    if (_profileSyncRunning) return;
    _profileSyncRunning = true;
    const deadlineAt = Date.now() + PROFILE_SYNC_BUDGET_MS;
    try {
        await driverProfileSyncService.syncDeltas({ deadlineAt });
        if (Date.now() < deadlineAt) await driverProfileSyncService.reconcile({ deadlineAt });
    } catch (error) {
        console.error('[DriverProfileSync] Saatlik senkron hatası:', error.message);
    } finally {
        _profileSyncRunning = false;
    }
}

function startAllCrons() {
    void checkWithdrawalSafety();
    if (_balanceGuardTimer) clearInterval(_balanceGuardTimer);
    _balanceGuardTimer = setInterval(checkWithdrawalSafety, 60 * 1000);
    // 1. LeaderboardService ilk sync (server start)
    leaderboardService.startCron().catch(err => {
        console.error('[CronManager] LeaderboardService başlatma hatası:', err.message);
    });

    // 2. UPT durum takip (her 5 dk)
    if (global._paymentCheckCron) clearInterval(global._paymentCheckCron);
    global._paymentCheckCron = setInterval(() => {
        void _runPaymentChecks('cron');
    }, 5 * 60 * 1000);

    // 2b. Hizli Yandex reconcile (takilan odemeleri cabuk bankaya aktar + esikte alarm)
    if (global._reconcileFastCron) clearInterval(global._reconcileFastCron);
    global._reconcileFastCron = setInterval(() => {
        void _runFastReconcile();
    }, config.alerts?.reconcileFastIntervalMs || 30000);

    // 2d. Banka adimi belirsiz kalan cekimler: 10 dk icinde 3 deneme, sonra admin karari (her 1 dk)
    if (global._bankRetryCron) clearInterval(global._bankRetryCron);
    global._bankRetryCron = setInterval(() => {
        void bankRetryService.runBankRetries();
    }, 60 * 1000);

    // 2e. Ziraat ile gönderilen çekimlerin takibi: kesinleştirme, belirsiz sonuç, geri dönen transfer (her 1 dk)
    if (global._ziraatStatusCron) clearInterval(global._ziraatStatusCron);
    global._ziraatStatusCron = setInterval(() => {
        void ziraatStatusService.runZiraatChecks();
    }, 60 * 1000);

    // 2c. Gündüz periyodik delta — eksik kalan yolculukları gün içinde telafi eder;
    // resumable (DB watermark'ından devam eder), bakım penceresinde atlanır.
    if (_deltaCron) clearInterval(_deltaCron);
    if (DAYTIME_DELTA_ENABLED) {
        _deltaCron = setInterval(() => { void _runDaytimeDelta(); }, DAYTIME_DELTA_INTERVAL_MS);
        console.log(`[CronManager] Gündüz delta sync etkin (her ${Math.round(DAYTIME_DELTA_INTERVAL_MS / 60000)} dk).`);
    }

    // İlk UPT check — restart sonrası bekleyenleri yakala
    if (_paymentInitialTimer) clearTimeout(_paymentInitialTimer);
    _paymentInitialTimer = setTimeout(() => {
        _paymentInitialTimer = null;
        void _runPaymentChecks('ilk çalışma');
    }, 5000);

    // 3. Sürücü profil senkronu (saatlik, çekimi engellemez)
    if (_profileSyncTimer) clearInterval(_profileSyncTimer);
    _profileSyncTimer = setInterval(() => { void _runProfileSync(); }, PROFILE_SYNC_INTERVAL_MS);
    if (_profileSyncInitialTimer) clearTimeout(_profileSyncInitialTimer);
    _profileSyncInitialTimer = setTimeout(() => {
        _profileSyncInitialTimer = null;
        void _runProfileSync();
    }, 2 * 60 * 1000);

    console.log('[CronManager] Tüm periyodik görevler başlatıldı.');
}

function stopAllCrons() {
    if (_balanceGuardTimer) clearInterval(_balanceGuardTimer);
    _balanceGuardTimer = null;
    if (leaderboardService && typeof leaderboardService.stopCron === 'function') {
        leaderboardService.stopCron();
    }
    if (global._paymentCheckCron) {
        clearInterval(global._paymentCheckCron);
        global._paymentCheckCron = null;
    }
    if (global._reconcileFastCron) {
        clearInterval(global._reconcileFastCron);
        global._reconcileFastCron = null;
    }
    // Kapanışta yeni banka adımı başlatan işler de durur.
    for (const key of ['_bankRetryCron', '_ziraatStatusCron']) {
        if (global[key]) { clearInterval(global[key]); global[key] = null; }
    }
    if (_deltaCron) {
        clearInterval(_deltaCron);
        _deltaCron = null;
    }
    if (_paymentInitialTimer) {
        clearTimeout(_paymentInitialTimer);
        _paymentInitialTimer = null;
    }
    if (_profileSyncTimer) {
        clearInterval(_profileSyncTimer);
        _profileSyncTimer = null;
    }
    if (_profileSyncInitialTimer) {
        clearTimeout(_profileSyncInitialTimer);
        _profileSyncInitialTimer = null;
    }
    console.log('[CronManager] Tüm periyodik görevler durduruldu.');
}

module.exports = { startAllCrons, stopAllCrons };
