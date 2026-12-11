import { useState } from 'react';
import Modal from './Modal';

interface UpdateDialogProps {
    isOpen: boolean;
    status: Exclude<UpdateStatus, { state: 'idle' }>;
    /**
     * Chiusura: prima del download vale «Non ora» (non si scarica niente, lo si
     * richiede al prossimo avvio); durante il download nasconde la finestra e il
     * download continua, con l'avanzamento nell'intestazione.
     */
    onClose: () => void;
}

const MB = 1024 * 1024;
const mb = (bytes: number) => (bytes / MB).toFixed(1).replace('.', ',');

/** «circa 40 secondi», «circa 2 minuti»: una stima, non un cronometro. */
const remainingText = (s: Extract<UpdateStatus, { state: 'downloading' }>) => {
    if (s.bytesPerSecond <= 0 || s.total <= 0) return null;
    const sec = Math.max(1, Math.round((s.total - s.transferred) / s.bytesPerSecond));
    if (sec === 1) return 'circa un secondo';
    if (sec < 60) return `circa ${sec} secondi`;
    const min = Math.round(sec / 60);
    return min === 1 ? 'circa un minuto' : `circa ${min} minuti`;
};

/**
 * Aggiornamento, dalla 0.10.6: prima la domanda, poi la barra, poi l'installazione.
 *
 * App lo apre solo fuori dalla diretta (mai sopra una sessione attiva o un
 * collegamento in corso) e quando nessun'altra finestra è aperta. Il main
 * rifiuta comunque download e installazione durante una sessione: qui il
 * rifiuto, se arriva, viene mostrato invece di sparire nel registro.
 */
const UpdateDialog = ({ isOpen, status, onClose }: UpdateDialogProps) => {
    const [busy, setBusy] = useState(false);
    const [refusal, setRefusal] = useState<string | null>(null);

    const act = async (call: () => Promise<{ ok: boolean; message?: string }>, fallback: string) => {
        setBusy(true);
        setRefusal(null);
        try {
            const res = await call();
            if (!res.ok) setRefusal(res.message || fallback);
        } catch {
            setRefusal(fallback);
        } finally {
            setBusy(false);
        }
    };
    const download = () => act(() => window.electronAPI.downloadUpdate(), 'Non è stato possibile avviare il download.');
    const install = () => act(() => window.electronAPI.installUpdate(), "Non è stato possibile avviare l'installazione.");

    const title = status.state === 'available' ? 'Aggiornamento disponibile'
        : status.state === 'downloading' ? 'Scarico l’aggiornamento'
            : status.state === 'ready' ? 'Aggiornamento pronto'
                : 'Download non riuscito';

    const primaryBtn = 'h-14 px-8 rounded-xl border border-sf-green bg-sf-greenStrong text-white text-[17px] font-extrabold hover:brightness-110 disabled:opacity-60 disabled:cursor-wait';
    const secondaryBtn = 'h-14 px-7 rounded-xl border border-sf-lineStrong bg-sf-raised text-sf-ink text-[17px] font-bold hover:bg-sf-sunken disabled:opacity-45 disabled:cursor-not-allowed';

    return (
        <Modal isOpen={isOpen} onClose={onClose} title={title} maxWidth="max-w-xl" closeOnBackdrop={false}>
            <div className="flex flex-col gap-5 p-7">
                {status.state === 'available' && (
                    <>
                        <p className="text-[22px] font-extrabold leading-snug text-sf-ink">
                            È uscita la versione {status.version} di StreamFlow. Vuoi aggiornare adesso?
                        </p>
                        <p className="text-[17px] leading-relaxed text-sf-inkSoft">
                            Adesso hai la {__APP_VERSION__}. Il download dura un paio di minuti e lo segui qui;
                            poi StreamFlow si chiude, si installa in pochi secondi e si riapre da solo.
                            Impostazioni e password memorizzate restano come sono.
                        </p>
                        <p className="text-[16px] leading-relaxed text-sf-inkDim">
                            Con <strong className="text-sf-ink">Non ora</strong> non si scarica niente: te lo
                            richiedo la prossima volta che apri StreamFlow.
                        </p>
                    </>
                )}

                {status.state === 'downloading' && (() => {
                    const pct = Math.floor(status.percent);
                    const left = remainingText(status);
                    return (
                        <>
                            <p className="text-[22px] font-extrabold leading-snug text-sf-ink">
                                Scarico la versione {status.version}…
                            </p>
                            <div
                                role="progressbar"
                                aria-label="Download dell'aggiornamento"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={pct}
                                aria-valuetext={`${pct} per cento`}
                                className="h-6 w-full rounded-full bg-sf-track border border-sf-line overflow-hidden"
                            >
                                <div
                                    className="h-full bg-sf-green transition-[width] duration-300"
                                    style={{ width: `${Math.max(2, Math.min(100, status.percent))}%` }}
                                />
                            </div>
                            <div className="flex flex-wrap items-baseline justify-between gap-3">
                                <span className="font-mono text-[28px] font-extrabold tabular-nums text-sf-ink">{pct} %</span>
                                <span className="text-[16px] text-sf-inkSoft tabular-nums">
                                    {status.total > 0 ? `${mb(status.transferred)} di ${mb(status.total)} MB` : 'in partenza…'}
                                    {left ? ` · ${left}` : ''}
                                </span>
                            </div>
                            <p className="text-[16px] leading-relaxed text-sf-inkDim">
                                Finito il download StreamFlow si chiude, si installa e si riapre da solo.
                                Puoi nascondere questa finestra: il download continua.
                            </p>
                        </>
                    );
                })()}

                {status.state === 'ready' && (
                    status.installing ? (
                        <p className="text-[22px] font-extrabold leading-snug text-sf-ink">
                            Installo la versione {status.version}: StreamFlow si chiude e si riapre da solo fra pochi secondi.
                        </p>
                    ) : (
                        <>
                            <p className="text-[22px] font-extrabold leading-snug text-sf-ink">
                                La versione {status.version} è scaricata.
                            </p>
                            <p className="text-[17px] leading-relaxed text-sf-inkSoft">
                                Con <strong className="text-sf-ink">Installa ora</strong> StreamFlow si chiude e si
                                riapre da solo fra pochi secondi. Se aspetti, si installa quando chiudi StreamFlow.
                            </p>
                        </>
                    )
                )}

                {status.state === 'failed' && (
                    <>
                        <p className="text-[22px] font-extrabold leading-snug text-sf-ink">
                            Il download della versione {status.version} si è interrotto.
                        </p>
                        <p className="text-[17px] leading-relaxed text-sf-inkSoft">
                            Di solito è la connessione a Internet. Puoi riprovare adesso, oppure più tardi:
                            te lo richiedo al prossimo avvio. StreamFlow funziona come prima.
                        </p>
                        <p className="text-[14px] text-sf-inkDim font-mono break-all">{status.message}</p>
                    </>
                )}

                {refusal && (
                    <p role="alert" className="text-[15px] text-sf-redInk bg-sf-onair/10 border border-sf-onair/50 rounded-xl px-4 py-3">
                        {refusal}
                    </p>
                )}

                <div className="flex flex-wrap justify-end gap-3 pt-1">
                    {status.state === 'available' && (
                        <>
                            <button type="button" onClick={onClose} disabled={busy} className={secondaryBtn}>Non ora</button>
                            <button type="button" autoFocus onClick={() => { void download(); }} disabled={busy} className={primaryBtn}>
                                Sì, aggiorna
                            </button>
                        </>
                    )}
                    {status.state === 'downloading' && (
                        <button type="button" autoFocus onClick={onClose} className={secondaryBtn}>Nascondi</button>
                    )}
                    {status.state === 'ready' && !status.installing && (
                        <button type="button" autoFocus onClick={() => { void install(); }} disabled={busy} className={primaryBtn}>
                            {busy ? 'Installo…' : 'Installa ora'}
                        </button>
                    )}
                    {status.state === 'failed' && (
                        <>
                            <button type="button" onClick={onClose} disabled={busy} className={secondaryBtn}>Più tardi</button>
                            <button type="button" autoFocus onClick={() => { void download(); }} disabled={busy} className={primaryBtn}>
                                Riprova
                            </button>
                        </>
                    )}
                </div>
            </div>
        </Modal>
    );
};

export default UpdateDialog;
