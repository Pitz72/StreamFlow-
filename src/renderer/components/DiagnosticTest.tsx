import { useEffect, useState } from 'react';

/**
 * Il test di connessione con l'esito DENTRO la finestra (M11, analisi del 13/11/2026).
 *
 * Fino alla 0.10.5 il pannello cambiava solo la scritta del pulsante: i passi
 * finivano nel registro in basso, sotto il fondo scuro della finestra, e se il
 * test riusciva non compariva niente. Lo stato viene dal processo principale,
 * così chiudere e riaprire la finestra non perde il test in corso né l'esito.
 */

const STEPS: { id: DiagnosticStepId; label: string }[] = [
    { id: 'dns', label: 'Trovo il server' },
    { id: 'tcp', label: 'Apro la porta' },
    { id: 'auth', label: 'Provo nome utente e password' },
    { id: 'probe', label: 'Trasmetto 20 secondi di prova' },
];

const MARK: Record<DiagnosticStatus['steps'][DiagnosticStepId]['state'], { sign: string; cls: string; word: string }> = {
    pending: { sign: '·', cls: 'text-sf-inkFaint border-sf-line', word: 'da fare' },
    running: { sign: '…', cls: 'text-sf-amberInk border-sf-amberInk/60', word: 'in corso' },
    ok: { sign: '✓', cls: 'text-sf-green border-sf-green', word: 'riuscito' },
    fail: { sign: '✗', cls: 'text-sf-redInk border-sf-onair', word: 'fallito' },
    skipped: { sign: '–', cls: 'text-sf-inkFaint border-sf-line', word: 'non fatto' },
};

const clockTime = (ms: number) => new Date(ms).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

interface Props {
    /** C'è una diretta, un collegamento o una riconnessione: il test non parte. */
    sessionActive: boolean;
    onStart: () => void;
}

const DiagnosticTest = ({ sessionActive, onStart }: Props) => {
    const [status, setStatus] = useState<DiagnosticStatus | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        const api = window.electronAPI;
        void api.getDiagnosticStatus().then(setStatus).catch(() => {});
        return api.onDiagnosticStatus(setStatus);
    }, []);

    // La barra della prova avanza da sola: il main manda solo l'istante di partenza.
    const probing = status?.running && status.probeStartedAt !== null;
    useEffect(() => {
        if (!probing) return;
        const t = setInterval(() => setNow(Date.now()), 250);
        return () => clearInterval(t);
    }, [probing]);

    const running = status?.running ?? false;
    const touched = status !== null && (running || status.result !== null);
    const elapsed = probing && status?.probeStartedAt ? Math.min(status.probeSeconds, (now - status.probeStartedAt) / 1000) : 0;

    const copy = async () => {
        if (!status?.result) return;
        const text = `StreamFlow ${__APP_VERSION__} — test connessione delle ${clockTime(status.result.finishedAt)}\n`
            + `Esito: ${status.result.ok ? 'riuscito' : 'non riuscito'}. ${status.result.verdict}\n\n`
            + STEPS.map((s) => `${MARK[status.steps[s.id].state].sign} ${s.label}: ${status.steps[s.id].detail ?? MARK[status.steps[s.id].state].word}`).join('\n')
            + `\n\nDettaglio:\n${status.result.summary}`;
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 2500);
        } catch { /* appunti non disponibili */ }
    };

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
                <button
                    type="button"
                    onClick={onStart}
                    disabled={running || sessionActive}
                    className="h-12 px-6 rounded-xl border border-sf-green bg-sf-greenStrong text-white text-[16px] font-extrabold hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                    {running ? 'Test in corso…' : status?.result ? 'Rifai il test' : 'Test connessione'}
                </button>
                {sessionActive && !running && (
                    <span className="text-[14px] text-sf-inkDim">Si fa solo a diretta ferma: il test usa lo stesso canale.</span>
                )}
            </div>

            {touched && status && (
                <ol className="flex flex-col gap-2" aria-label="Passi del test">
                    {STEPS.map((s) => {
                        const st = status.steps[s.id];
                        const m = MARK[st.state];
                        return (
                            <li key={s.id} className="flex items-start gap-3">
                                <span
                                    aria-hidden="true"
                                    className={`shrink-0 w-9 h-9 rounded-full border-2 flex items-center justify-center text-[20px] font-black leading-none ${m.cls}`}
                                >
                                    {m.sign}
                                </span>
                                <span className="flex flex-col min-w-0 pt-1">
                                    <span className={`text-[16px] font-bold ${st.state === 'pending' || st.state === 'skipped' ? 'text-sf-inkDim' : 'text-sf-ink'}`}>
                                        {s.label} <span className="sr-only">: {m.word}</span>
                                    </span>
                                    {st.detail && <span className="text-[14px] text-sf-inkSoft break-words">{st.detail}</span>}
                                    {s.id === 'probe' && st.state === 'running' && (
                                        <span className="flex items-center gap-3 mt-1.5">
                                            <span
                                                role="progressbar"
                                                aria-label="Secondi di trasmissione di prova"
                                                aria-valuemin={0}
                                                aria-valuemax={status.probeSeconds}
                                                aria-valuenow={Math.floor(elapsed)}
                                                className="h-3 w-64 max-w-full rounded-full bg-sf-track overflow-hidden"
                                            >
                                                <span className="block h-full bg-sf-amberInk transition-[width] duration-200" style={{ width: `${(elapsed / status.probeSeconds) * 100}%` }} />
                                            </span>
                                            <span className="font-mono text-[14px] tabular-nums text-sf-inkSoft">
                                                {Math.floor(elapsed)} / {status.probeSeconds} s
                                            </span>
                                        </span>
                                    )}
                                </span>
                            </li>
                        );
                    })}
                </ol>
            )}

            {status?.result && (
                <div
                    role="status"
                    className={`rounded-xl border-2 px-5 py-4 flex flex-col gap-3 ${status.result.ok ? 'border-sf-green bg-sf-greenDeep/60' : 'border-sf-onair bg-sf-onair/10'}`}
                >
                    <p className={`text-[20px] font-extrabold ${status.result.ok ? 'text-sf-green' : 'text-sf-redInk'}`}>
                        {status.result.ok ? '✓ Test riuscito' : '✗ Test non riuscito'}
                        <span className="text-[14px] font-semibold text-sf-inkDim"> · alle {clockTime(status.result.finishedAt)}</span>
                    </p>
                    <p className="text-[16px] leading-relaxed text-sf-ink">{status.result.verdict}</p>
                    <div>
                        <button type="button" onClick={() => { void copy(); }} className="sf-btn">
                            {copied ? 'Copiato negli appunti' : 'Copia l’esito'}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default DiagnosticTest;
