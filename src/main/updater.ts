import { app, ipcMain, BrowserWindow } from 'electron';
import { autoUpdater } from 'electron-updater';

/**
 * Aggiornamento dalle release GitHub di Pitz72/StreamFlow-.
 *
 * Le release nascono solo a mano (workflow "Build & Release" lanciato dal sito):
 * un push non pubblica niente, quindi non arriva niente ai DJ.
 *
 * Dalla 0.10.6 si chiede PRIMA di scaricare (voluto da Simone il 6/11/2026: con la
 * 0.10.3 la finestra arrivava «dopo un bel po'», a download finito):
 * 1. appena StreamFlow si apre si guarda se c'è una versione nuova;
 * 2. se c'è, l'interfaccia chiede «Aggiorno adesso?»;
 * 3. sì → download con la barra di avanzamento, poi installazione e riavvio;
 *    no → non si scarica niente, e lo si richiede al prossimo avvio.
 *
 * Una diretta non va mai toccata: durante una sessione non si cerca, non si
 * installa, e un download finito a diretta iniziata aspetta la chiusura.
 */

export type UpdateState =
    | { state: 'idle' }
    | { state: 'available'; version: string }
    | { state: 'downloading'; version: string; percent: number; transferred: number; total: number; bytesPerSecond: number }
    /** installing: StreamFlow si sta chiudendo per installare. */
    | { state: 'ready'; version: string; installing: boolean }
    | { state: 'failed'; version: string; message: string };

/** Il primo controllo parte appena la finestra c'è: è la prima cosa che si vede. */
const FIRST_CHECK_DELAY_MS = 1_500;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Il tempo di leggere «Installo…» prima che StreamFlow si chiuda. */
const INSTALL_DELAY_MS = 1_500;

let current: UpdateState = { state: 'idle' };
let boundWindow: BrowserWindow | null = null;
let started = false;

const publish = (next: UpdateState) => {
    current = next;
    if (!boundWindow || boundWindow.isDestroyed()) return;
    try {
        boundWindow.webContents.send('UPDATE_STATUS', current);
    } catch { /* finestra in chiusura */ }
};

export const setUpdaterWindow = (win: BrowserWindow) => { boundWindow = win; };

const firstLine = (err: unknown) =>
    (err instanceof Error ? err.message : String(err ?? 'errore sconosciuto')).split('\n')[0];

/** Ciò che serve all'updater, vero o simulato. */
interface UpdateBackend {
    check: () => void;
    download: () => void;
    install: () => void;
}

export const initUpdater = (
    isSessionActive: () => boolean,
    log: (level: 'info' | 'success' | 'error', message: string) => void,
) => {
    if (started) return;
    started = true;

    let backend: UpdateBackend | null = null;

    const installNow = (version: string) => {
        log('info', `installo la versione ${version} e riavvio StreamFlow`);
        publish({ state: 'ready', version, installing: true });
        setTimeout(() => {
            // Una diretta partita in questi secondi vince: si installa alla chiusura.
            if (isSessionActive()) {
                log('info', `installazione della versione ${version} rimandata: è partita una diretta`);
                publish({ state: 'ready', version, installing: false });
                return;
            }
            backend?.install();
        }, INSTALL_DELAY_MS);
    };

    const onDownloaded = (version: string) => {
        // Il sì è già stato dato: si installa subito, a meno che nel frattempo sia
        // partita una diretta. Allora aspetta la chiusura (o il pulsante).
        if (isSessionActive()) {
            publish({ state: 'ready', version, installing: false });
            log('success', `versione ${version} scaricata: si installa alla chiusura di StreamFlow, a diretta finita`);
            return;
        }
        log('success', `versione ${version} scaricata`);
        installNow(version);
    };

    ipcMain.handle('get-update-status', () => current);

    ipcMain.handle('download-update', () => {
        if (!backend) return { ok: false, message: 'Aggiornamento non disponibile in questa copia di StreamFlow.' };
        if (current.state !== 'available' && current.state !== 'failed') {
            return { ok: false, message: 'Non c\'è un aggiornamento da scaricare.' };
        }
        if (isSessionActive()) return { ok: false, message: 'Sei in diretta: aggiorni a diretta finita.' };
        const { version } = current;
        log('info', `scarico la versione ${version}`);
        publish({ state: 'downloading', version, percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 });
        backend.download();
        return { ok: true };
    });

    ipcMain.handle('install-update', () => {
        if (current.state !== 'ready') return { ok: false, message: 'Nessun aggiornamento pronto.' };
        if (current.installing) return { ok: true };
        if (isSessionActive()) return { ok: false, message: 'Sei in diretta: l\'aggiornamento si installerà alla chiusura.' };
        installNow(current.version);
        return { ok: true };
    });

    const check = () => {
        if (!backend || isSessionActive()) return;
        // Domanda già fatta, download in corso o pronto: non si ricomincia.
        if (current.state !== 'idle') return;
        backend.check();
    };

    if (app.isPackaged) {
        backend = realBackend(log, onDownloaded);
    } else if (process.env.STREAMFLOW_FAKE_UPDATE) {
        // Solo per il collaudo in sviluppo: simula versione, download e installazione.
        backend = fakeBackend(process.env.STREAMFLOW_FAKE_UPDATE, log, onDownloaded);
    } else {
        // npm run electron:dev: non c'è niente da aggiornare.
        return;
    }

    setTimeout(check, FIRST_CHECK_DELAY_MS);
    setInterval(check, CHECK_INTERVAL_MS);
};

function realBackend(
    log: (level: 'info' | 'success' | 'error', message: string) => void,
    onDownloaded: (version: string) => void,
): UpdateBackend {
    autoUpdater.logger = null;
    // Si scarica solo dopo il sì.
    autoUpdater.autoDownload = false;
    // Un download finito a diretta iniziata si installa alla chiusura.
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;

    let lastLoggedTenth = -1;

    autoUpdater.on('update-available', (info) => {
        log('info', `nuova versione ${info.version} disponibile: chiedo se scaricarla`);
        publish({ state: 'available', version: info.version });
    });
    autoUpdater.on('download-progress', (p) => {
        if (current.state !== 'downloading') return;
        publish({
            state: 'downloading',
            version: current.version,
            percent: Math.max(0, Math.min(100, p.percent)),
            transferred: p.transferred,
            total: p.total,
            bytesPerSecond: p.bytesPerSecond,
        });
        // Nel file una riga ogni 10 %: basta a capire dove si è fermato un download.
        const tenth = Math.floor(p.percent / 10);
        if (tenth !== lastLoggedTenth) {
            lastLoggedTenth = tenth;
            log('info', `download aggiornamento: ${Math.round(p.percent)} %`);
        }
    });
    autoUpdater.on('update-downloaded', (info) => onDownloaded(info.version));
    autoUpdater.on('error', (err) => {
        if (current.state === 'downloading') {
            const message = firstLine(err);
            log('error', `download dell'aggiornamento non riuscito (${message})`);
            publish({ state: 'failed', version: current.version, message });
            return;
        }
        // Senza rete o con GitHub giù è normale: niente allarmi, solo una riga nel log.
        log('info', `controllo aggiornamenti non riuscito (${firstLine(err)})`);
    });

    return {
        check: () => { autoUpdater.checkForUpdates().catch(() => { /* già gestito da 'error' */ }); },
        download: () => {
            lastLoggedTenth = -1;
            autoUpdater.downloadUpdate().catch(() => { /* già gestito da 'error' */ });
        },
        // Silenzioso e con riavvio: chi ha detto sì si aspetta di ritrovare l'app.
        install: () => autoUpdater.quitAndInstall(true, true),
    };
}

/**
 * Simulazione per il collaudo: STREAMFLOW_FAKE_UPDATE=<versione> (in sviluppo).
 * Con «<versione>:errore» il download si interrompe a metà.
 */
function fakeBackend(
    spec: string,
    log: (level: 'info' | 'success' | 'error', message: string) => void,
    onDownloaded: (version: string) => void,
): UpdateBackend {
    const [version, mode] = spec.split(':');
    const total = 120 * 1024 * 1024;
    return {
        check: () => {
            log('info', `[simulazione] nuova versione ${version} disponibile: chiedo se scaricarla`);
            publish({ state: 'available', version });
        },
        download: () => {
            let transferred = 0;
            const timer = setInterval(() => {
                transferred = Math.min(total, transferred + total / 20);
                const percent = (transferred / total) * 100;
                if (mode === 'errore' && percent >= 50) {
                    clearInterval(timer);
                    log('error', '[simulazione] download dell\'aggiornamento non riuscito (net::ERR_CONNECTION_RESET)');
                    publish({ state: 'failed', version, message: 'net::ERR_CONNECTION_RESET' });
                    return;
                }
                publish({ state: 'downloading', version, percent, transferred, total, bytesPerSecond: total / 10 });
                if (transferred >= total) {
                    clearInterval(timer);
                    onDownloaded(version);
                }
            }, 400);
        },
        install: () => log('info', '[simulazione] qui StreamFlow si chiuderebbe per installare'),
    };
}
