import { useEffect, useRef } from 'react';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    title: string;
    children: React.ReactNode;
    maxWidth?: string;
    /** false per i modali con form lunghi (es. Configurazione): un click
     *  accidentale sul backdrop non deve scartare l'input digitato. */
    closeOnBackdrop?: boolean;
}

const Modal = ({ isOpen, onClose, title, children, maxWidth = 'max-w-md', closeOnBackdrop = true }: ModalProps) => {
    const boxRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!isOpen) return;
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { onClose(); return; }
            // Il Tab gira dentro la finestra: fino alla 0.10.5 usciva sulla
            // schermata dietro, invisibile sotto il fondo scuro.
            if (e.key !== 'Tab' || !boxRef.current) return;
            const items = [...boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
            if (items.length === 0) return;
            const first = items[0];
            const last = items[items.length - 1];
            const inside = boxRef.current.contains(document.activeElement);
            if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [isOpen, onClose]);

    // All'apertura il fuoco entra nella finestra (se nessun pulsante lo ha già
    // preso con autoFocus); alla chiusura torna dove era.
    useEffect(() => {
        if (!isOpen) return;
        const before = document.activeElement as HTMLElement | null;
        if (boxRef.current && !boxRef.current.contains(document.activeElement)) boxRef.current.focus();
        return () => { if (before && document.contains(before)) before.focus(); };
    }, [isOpen]);

    if (!isOpen) return null;

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75"
            onClick={closeOnBackdrop ? onClose : undefined}
        >
            <div
                ref={boxRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-label={title}
                onClick={(e) => e.stopPropagation()}
                className={`${maxWidth} w-full mx-6 focus:outline-none max-h-[90vh] flex flex-col bg-sf-surface border border-sf-lineStrong rounded-[20px] shadow-2xl overflow-hidden`}
            >
                <div className="h-[72px] shrink-0 flex items-center justify-between px-7 border-b border-sf-line">
                    <h2 className="text-[20px] font-extrabold text-sf-ink">{title}</h2>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Chiudi"
                        title="Chiudi (Esc)"
                        className="w-10 h-10 rounded-xl border border-sf-lineStrong bg-sf-raised text-sf-inkSoft hover:text-sf-ink flex items-center justify-center"
                    >
                        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                            <path d="M6 6l12 12 M18 6 6 18" />
                        </svg>
                    </button>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto">
                    {children}
                </div>
            </div>
        </div>
    );
};

export default Modal;
