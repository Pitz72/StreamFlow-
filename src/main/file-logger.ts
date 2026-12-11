import { app, shell } from 'electron';
import fs from 'fs';
import path from 'path';

/**
 * Log diagnostico su file (D1).
 *
 * Nasce da un caso reale: un DJ non riusciva a connettersi e l'unica traccia
 * disponibile era il pannello a video — 50 eventi in memoria, persi alla
 * chiusura, e senza lo stderr grezzo di FFmpeg che è dove sta la diagnosi.
 * Qui scriviamo tutto su file così l'utente può semplicemente allegarlo.
 *
 * Regole non negoziabili:
 * - NON deve mai far fallire l'app: ogni operazione è in try/catch silenzioso.
 * - NON deve mai contenere credenziali (vedi `redact`).
 */

/** Giorni di storico mantenuti; oltre, i file vengono eliminati all'avvio. */
const RETENTION_DAYS = 7;

let logFilePath: string | null = null;
/** Giorno del file aperto: a mezzanotte si passa al file del giorno nuovo. */
let logFileDay = '';
let initialized = false;

/**
 * Rimuove le credenziali dal testo prima della scrittura.
 * L'header Authorization Basic contiene user:password in base64 — decodificabile
 * da chiunque riceva il file. Stessa cura per le query string tipo `password=`.
 */
export function redact(text: string): string {
    return text
        .replace(/(Authorization:\s*Basic\s+)\S+/gi, '$1***REDACTED***')
        .replace(/(password["'\s:=]+)[^\s"',&]+/gi, '$1***REDACTED***')
        .replace(/:\/\/[^:/@\s]+:[^@\s]+@/g, '://***REDACTED***@');
}

const pad = (n: number) => String(n).padStart(2, '0');

const stamp = (d: Date) =>
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;

const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function getLogDir(): string {
    return path.join(app.getPath('documents'), 'StreamFlow', 'logs');
}

/** Elimina i log più vecchi di RETENTION_DAYS. Silenzioso su qualunque errore. */
function pruneOldLogs(dir: string) {
    try {
        const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
        for (const name of fs.readdirSync(dir)) {
            if (!name.startsWith('streamflow-') || !name.endsWith('.log')) continue;
            const full = path.join(dir, name);
            if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
        }
    } catch { /* storico non potato: irrilevante */ }
}

/**
 * Prepara la cartella e apre il file del giorno. Idempotente.
 * @returns true se il log su file è operativo.
 */
export function initFileLogger(): boolean {
    if (initialized) return logFilePath !== null;
    initialized = true;
    try {
        const dir = getLogDir();
        fs.mkdirSync(dir, { recursive: true });
        pruneOldLogs(dir);
        logFileDay = dayKey(new Date());
        logFilePath = path.join(dir, `streamflow-${logFileDay}.log`);

        const header = [
            '',
            '='.repeat(72),
            `StreamFlow ${app.getVersion()} — avvio ${dayKey(new Date())} ${stamp(new Date())}`,
            `piattaforma: ${process.platform} ${process.arch} | electron ${process.versions.electron} | node ${process.versions.node}`,
            '='.repeat(72),
            '',
        ].join('\n');
        fs.appendFileSync(logFilePath, header, 'utf8');
        return true;
    } catch {
        // Documenti non scrivibile (percorso reindirizzato, disco pieno, permessi):
        // l'app continua senza log su file.
        logFilePath = null;
        return false;
    }
}

/**
 * Il file in cui scrivere adesso. Fino alla 0.10.5 restava quello del giorno
 * d'avvio anche con StreamFlow aperto per più giorni: una diretta della notte
 * finiva nel file del giorno prima, e la pulizia dei 7 giorni lo cancellava prima.
 */
function currentFile(now: Date): string | null {
    if (!logFilePath) return null;
    const day = dayKey(now);
    if (day !== logFileDay) {
        const previous = logFileDay;
        logFileDay = day;
        logFilePath = path.join(path.dirname(logFilePath), `streamflow-${day}.log`);
        try {
            fs.appendFileSync(logFilePath, `\n${'='.repeat(72)}\nStreamFlow ${app.getVersion()} — continua dal ${previous} (programma aperto da prima di mezzanotte)\n${'='.repeat(72)}\n`, 'utf8');
        } catch { /* vedi writeLog */ }
    }
    return logFilePath;
}

/** Scrive una riga nel log del giorno. Mai lancia. */
export function writeLog(source: string, level: string, message: string) {
    const file = currentFile(new Date());
    if (!file) return;
    try {
        const line = `[${stamp(new Date())}] [${source}/${level}] ${redact(message)}\n`;
        fs.appendFileSync(file, line, 'utf8');
    } catch { /* scrittura fallita: la diretta viene prima del log */ }
}

/**
 * Scrive un blocco di output grezzo (stderr di FFmpeg), indentato per
 * distinguerlo dagli eventi applicativi. Mai lancia.
 */
export function writeRaw(tag: string, text: string) {
    const file = currentFile(new Date());
    if (!file) return;
    try {
        const body = redact(text)
            .split('\n')
            .map((l) => l.trimEnd())
            .filter((l) => l.length > 0)
            .map((l) => `    | ${l}`)
            .join('\n');
        if (!body) return;
        fs.appendFileSync(file, `[${stamp(new Date())}] [${tag}]\n${body}\n`, 'utf8');
    } catch { /* vedi writeLog */ }
}

export type ExportResult = { ok: true; file: string } | { ok: false; error: string };

/**
 * Raccoglie i log degli ultimi giorni (RETENTION_DAYS) in un solo file di testo sul
 * Desktop e lo mostra selezionato in Esplora risorse: lo speaker lo trascina in
 * WhatsApp o in una mail senza cercare cartelle. Nasce dalla diretta del 6/11/2026,
 * dove l'unico indizio (audio scartato dal microfono) stava nel file e non a video.
 * Giorni in ordine, dal più vecchio. Le credenziali non ci sono (vedi `redact`).
 * Se il Desktop non è scrivibile ripiega su Download, poi sulla cartella dei log.
 */
export function exportLogs(): ExportResult {
    try {
        const dir = getLogDir();
        const days = fs.existsSync(dir)
            ? fs.readdirSync(dir).filter((n) => n.startsWith('streamflow-') && n.endsWith('.log')).sort()
            : [];
        if (days.length === 0) return { ok: false, error: 'non c\'è ancora nessun log da esportare' };

        const now = new Date();
        const parts = [
            `Log di Runtime StreamFlow ${app.getVersion()}, esportati il ${dayKey(now)} alle ${stamp(now).slice(0, 5)}`,
            `${days.length} ${days.length === 1 ? 'giorno' : 'giorni'}: ${days.join(', ')}`,
        ];
        for (const name of days) {
            parts.push('', `########## ${name} ##########`, fs.readFileSync(path.join(dir, name), 'utf8'));
        }
        const fileName = `StreamFlow-log-${dayKey(now)}-${pad(now.getHours())}${pad(now.getMinutes())}.txt`;

        for (const target of ['desktop', 'downloads'] as const) {
            try {
                const dest = path.join(app.getPath(target), fileName);
                fs.writeFileSync(dest, parts.join('\n'), 'utf8');
                shell.showItemInFolder(dest);
                return { ok: true, file: dest };
            } catch { /* prova la cartella successiva */ }
        }
        const dest = path.join(dir, fileName);
        fs.writeFileSync(dest, parts.join('\n'), 'utf8');
        shell.showItemInFolder(dest);
        return { ok: true, file: dest };
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
}

/** Apre la cartella dei log in Esplora risorse. @returns percorso aperto, o null. */
export async function openLogFolder(): Promise<string | null> {
    try {
        const dir = getLogDir();
        fs.mkdirSync(dir, { recursive: true });
        await shell.openPath(dir);
        return dir;
    } catch {
        return null;
    }
}
