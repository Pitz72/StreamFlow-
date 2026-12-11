/**
 * Macchina a stati di StreamManager, con FFmpeg simulato.
 *
 * Il processo FFmpeg è un finto EventEmitter: i test gli fanno "stampare" le
 * stesse righe di stderr viste sul campo e decidono quando muore. Gli orologi
 * sono finti, così i 3s di tenuta, il minuto di stabilità e i ritardi di
 * riconnessione si attraversano in un istante.
 *
 * Il caso da cui nasce questo file: con password errata FFmpeg stampa una riga
 * di progresso ~0,65s prima del reset, e fino alla 0.8.4 bastava a dichiarare
 * ON AIR, salvare la password sbagliata e riconnettere all'infinito (sempre 1/5).
 */
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeProc extends EventEmitter {
    stderr: EventEmitter;
    stdout: EventEmitter;
    stdin: EventEmitter & { writable: boolean; destroyed: boolean; writableLength: number; write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    pid: number;
    args: string[];
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
}

const h = vi.hoisted(() => ({
    procs: [] as unknown[],
    captures: [] as unknown[],
    powerStart: vi.fn(() => 42),
    powerStop: vi.fn(),
    deletePassword: vi.fn(),
    httpAuthCheck: vi.fn(),
    exec: vi.fn(),
    portFree: vi.fn(() => Promise.resolve(false)),
}));

vi.mock('electron', () => ({
    app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test' },
    BrowserWindow: class {},
    powerSaveBlocker: { start: h.powerStart, stop: h.powerStop, isStarted: () => true },
}));
vi.mock('ffmpeg-static', () => ({ default: '/fake/ffmpeg' }));
// La registrazione locale crea la cartella in Documenti: nei test non si tocca il disco.
vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return { ...actual, default: { ...actual, mkdirSync: vi.fn() } };
});
vi.mock('child_process', async () => {
    const { EventEmitter: EE } = await import('events');
    return {
        spawn: (_cmd: string, args: string[]) => {
            const p = new EE() as FakeProc;
            p.args = args;
            p.stderr = new EE();
            p.stdout = new EE();
            const stdin = new EE() as FakeProc['stdin'];
            stdin.writable = true;
            stdin.destroyed = false;
            stdin.writableLength = 0;
            stdin.write = vi.fn();
            stdin.end = vi.fn();
            p.stdin = stdin;
            // La cattura del dispositivo scrive PCM su stdout; `procs` sono quelli che spediscono.
            const isCapture = args.at(-1) === 'pipe:1';
            p.pid = isCapture ? 5000 + h.captures.length : 1000 + h.procs.length;
            p.killed = false;
            p.kill = vi.fn();
            (isCapture ? h.captures : h.procs).push(p);
            return p;
        },
        exec: h.exec,
        execSync: vi.fn(),
    };
});
vi.mock('../zmq-command', () => ({
    isPortFree: h.portFree,
    sendFilterCommand: vi.fn(),
}));
vi.mock('../../file-logger', () => ({ writeRaw: vi.fn(), writeLog: vi.fn() }));
vi.mock('../../credentials', () => ({ deletePassword: h.deletePassword }));
vi.mock('../connection-diagnostic', () => ({ httpAuthCheck: h.httpAuthCheck }));

import { StreamManager } from '../ffmpeg-manager';

const PROGRESS = 'size=       8kB time=00:00:00.65 bitrate= 100.9kbits/s speed=   1x';
const RESET = 'Error muxing a packet\nError writing trailer: Error number -10054 occurred\nConversion failed!';

const baseConfig = {
    inputDeviceName: 'Microfono USB',
    host: 'player.example',
    port: '8005',
    password: 'segreta',
    mount: '/',
    icecastUser: 'dj',
    bitrate: '192',
    inputGain: '100',
};

let statuses: Array<[string, string | undefined]>;
/** Avvisi «dispositivo assente» mandati alla finestra: secondi, o null quando torna. */
let sources: Array<number | null>;
/** Avvisi «l'audio non esce» mandati alla finestra: secondi, o null quando riparte. */
let stalls: Array<number | null>;
let logs: string[];
let sm: StreamManager;

const lastProc = () => h.procs[h.procs.length - 1] as FakeProc;
const say = (p: FakeProc, text: string) => p.stderr.emit('data', Buffer.from(text));
const statusNames = () => statuses.map(([s]) => s);
const flush = () => vi.advanceTimersByTimeAsync(0);

/** Avvia e attende lo spawn (launch è asincrono per il controllo della porta ZMQ). */
const startSession = async (extra: Partial<typeof baseConfig & { mixMode: boolean; recordLocal: boolean }> = {}) => {
    await sm.start({ ...baseConfig, ...extra });
    await flush();
    return lastProc();
};

/**
 * La trasmissione scorre per `ms`. FFmpeg scrive una riga di progresso ogni
 * mezzo secondo: è da lì che il cane da guardia capisce che l'audio sta uscendo.
 */
const liveFor = async (p: FakeProc, ms: number) => {
    for (let t = 0; t < ms; t += 500) {
        say(p, PROGRESS);
        await vi.advanceTimersByTimeAsync(Math.min(500, ms - t));
    }
};

/** Progresso, tenuta di 3s superata: la diretta è confermata. */
const goLive = (p: FakeProc) => liveFor(p, 3000);

/** Il server chiude con un reset dopo `afterMs` di trasmissione. */
const resetAfter = async (p: FakeProc, afterMs: number) => {
    await liveFor(p, afterMs);
    say(p, RESET);
    p.emit('close', 1);
    await flush();
};

beforeEach(() => {
    vi.useFakeTimers();
    h.procs.length = 0;
    h.captures.length = 0;
    h.powerStart.mockClear();
    h.powerStop.mockClear();
    h.deletePassword.mockClear();
    h.httpAuthCheck.mockReset();
    h.exec.mockClear();
    h.portFree.mockClear();
    h.httpAuthCheck.mockResolvedValue({ status: 401, text: 'CREDENZIALI RIFIUTATE (401)' });
    statuses = [];
    stalls = [];
    sources = [];
    logs = [];
    const fakeWindow = {
        isDestroyed: () => false,
        webContents: {
            send: (ch: string, a: unknown, b?: string) => {
                if (ch === 'STREAM_STATUS') statuses.push([a as string, b]);
                else if (ch === 'STREAM_STALL') stalls.push(a as number | null);
                else if (ch === 'STREAM_SOURCE') sources.push(a as number | null);
            },
        },
    };
    sm = new StreamManager(fakeWindow as never);
    sm.setLogSink((_lvl, msg) => logs.push(msg));
});

afterEach(() => {
    sm.stop(true);
    vi.useRealTimers();
});

describe('password errata (il caso del 25/07/2026)', () => {
    it('non dichiara mai ON AIR e non riconnette', async () => {
        const p = await startSession();
        await resetAfter(p, 650);
        await vi.advanceTimersByTimeAsync(130_000); // più di tutto il backoff

        expect(statusNames()).not.toContain('connected');
        expect(statusNames()).not.toContain('reconnecting');
        expect(statusNames()).toContain('error');
        expect(h.procs).toHaveLength(1); // nessun secondo FFmpeg
    });

    it('chiede al server la risposta vera e con un 401 cancella la password memorizzata', async () => {
        const p = await startSession();
        await resetAfter(p, 650);
        await flush();

        expect(h.httpAuthCheck).toHaveBeenCalledTimes(1);
        expect(h.deletePassword).toHaveBeenCalledWith('dj');
        expect(statuses.at(-1)?.[1]).toMatch(/Password rifiutata.*401/);
    });

    it('senza un 401 certo non cancella niente', async () => {
        h.httpAuthCheck.mockResolvedValue({ status: 200, text: 'credenziali accettate (200)' });
        const p = await startSession();
        await resetAfter(p, 650);
        await flush();

        expect(h.deletePassword).not.toHaveBeenCalled();
    });
});

describe('conferma della diretta', () => {
    it('ON AIR solo dopo 3s di trasmissione continua', async () => {
        const p = await startSession();
        say(p, PROGRESS);
        await vi.advanceTimersByTimeAsync(2900);
        expect(statusNames()).not.toContain('connected');

        await vi.advanceTimersByTimeAsync(200);
        expect(statusNames()).toContain('connected');
    });

    it('un errore di connessione al primo collegamento chiude la sessione senza ritentare', async () => {
        const p = await startSession();
        say(p, '[tcp] Connection to tcp://player.example:8005 failed: Connection refused');
        p.emit('close', 1);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(statusNames()).toContain('error');
        expect(statusNames()).not.toContain('reconnecting');
        expect(sm.isSessionActive()).toBe(false);
    });
});

describe('riconnessione automatica', () => {
    it('dopo una diretta confermata i tentativi arrivano a 10 di 10 e poi si fermano', async () => {
        const first = await startSession();
        await goLive(first);
        await resetAfter(first, 2000);

        for (let attempt = 1; attempt <= 10; attempt++) {
            const announce = statuses.filter(([s]) => s === 'reconnecting').at(-1)?.[1] ?? '';
            expect(announce).toContain(`tentativo ${attempt} di 10`);
            await vi.advanceTimersByTimeAsync(StreamManagerDelays[attempt - 1]);
            await flush();
            await resetAfter(lastProc(), 800); // ogni tentativo cade prima della conferma
        }

        expect(statuses.at(-1)?.[0]).toBe('error');
        expect(statuses.at(-1)?.[1]).toMatch(/dopo 10 tentativi/);
        expect(sm.isSessionActive()).toBe(false);
    });

    it('un tentativo con "Connection refused" passa al successivo invece di chiudere', async () => {
        const first = await startSession();
        await goLive(first);
        await resetAfter(first, 2000);

        await vi.advanceTimersByTimeAsync(StreamManagerDelays[0]);
        await flush();
        const retry = lastProc();
        say(retry, 'Connection refused');
        retry.emit('close', 1);
        await flush();

        expect(statusNames()).not.toContain('error');
        expect(statuses.at(-1)?.[1]).toContain('tentativo 2 di 10');
    });

    it('il contatore si azzera solo dopo un minuto di diretta stabile', async () => {
        const first = await startSession();
        await goLive(first);
        await resetAfter(first, 2000);            // → 1/5

        await vi.advanceTimersByTimeAsync(StreamManagerDelays[0]);
        await flush();
        const second = lastProc();
        await goLive(second);
        await resetAfter(second, 10_000);         // in onda 13s: niente azzeramento → 2/5
        expect(statuses.at(-1)?.[1]).toContain('tentativo 2 di 10');

        await vi.advanceTimersByTimeAsync(StreamManagerDelays[1]);
        await flush();
        const third = lastProc();
        await goLive(third);
        await liveFor(third, 60_000); // minuto stabile
        say(third, RESET);
        third.emit('close', 1);
        await flush();
        expect(statuses.at(-1)?.[1]).toContain('tentativo 1 di 10');
    });
});

describe('MIX MODE', () => {
    it('senza audio dal mixer: errore dopo 5s, mai ON AIR', async () => {
        await startSession({ mixMode: true });
        await vi.advanceTimersByTimeAsync(5000);

        expect(statusNames()).not.toContain('connected');
        expect(statuses.at(-1)?.[0]).toBe('error');
        expect(statuses.at(-1)?.[1]).toMatch(/mixer non produce audio/);
        expect(sm.isSessionActive()).toBe(false);
    });

    it('con audio dal mixer e server lento: nessun errore, nessuno stato presunto', async () => {
        await startSession({ mixMode: true });
        sm.writeAudioChunk(Buffer.alloc(8192));
        await vi.advanceTimersByTimeAsync(8000);

        expect(statusNames()).toEqual(['connecting']);
    });
});

// Misurato il 13/11/2026 con ffmpeg-static: se il PCM della MIX MODE si ferma
// con stdin aperto, FFmpeg resta vivo, non scrive più righe di progresso e non
// si accorge nemmeno che il server ha chiuso. «In onda» restava acceso.
describe('cane da guardia sull\'audio in uscita (G12)', () => {
    it('audio fermo a diretta confermata: avviso dopo 5s, chiusura e riconnessione dopo 20s', async () => {
        const p = await startSession();
        await goLive(p);                              // ultima riga di progresso a 2,5s
        await vi.advanceTimersByTimeAsync(4000);
        expect(stalls).toEqual([]);

        await vi.advanceTimersByTimeAsync(1500);
        expect(stalls.at(-1)).toBe(5);
        expect(logs.join('\n')).toMatch(/linea ferma: il mixer manda audio ma non arriva al server.*da 5 secondi/);
        expect(statuses.at(-1)?.[0]).toBe('connected'); // la sessione c'è ancora
        expect(p.stdin.end).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(15_000);
        expect(p.stdin.end).toHaveBeenCalled();
        // L'avviso resta mentre il processo chiude: niente «In onda» di passaggio.
        expect(stalls.at(-1)).toBeGreaterThanOrEqual(20);

        p.emit('close', 0);
        await flush();
        expect(stalls.at(-1)).toBeNull();             // l'avviso lascia il posto alla riconnessione
        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
        expect(logs.join('\n')).toMatch(/connessione persa: linea ferma.*da 20 secondi/);
    });

    it('se l\'audio riparte l\'avviso sparisce e il collegamento resta', async () => {
        const p = await startSession();
        await goLive(p);
        await vi.advanceTimersByTimeAsync(8000);
        expect(stalls.at(-1)).toBeGreaterThanOrEqual(5);

        await liveFor(p, 30_000);
        expect(stalls.at(-1)).toBeNull();
        expect(p.stdin.end).not.toHaveBeenCalled();
        expect(statuses.at(-1)?.[0]).toBe('connected');
        expect(h.procs).toHaveLength(1);
    });

    it('una diretta che scorre non fa scattare niente', async () => {
        const p = await startSession();
        await goLive(p);
        await liveFor(p, 120_000);

        expect(stalls).toEqual([]);
        expect(p.stdin.end).not.toHaveBeenCalled();
    });

    it('MIX MODE: il mixer che smette di consegnare audio viene chiamato per nome', async () => {
        const p = await startSession({ mixMode: true });
        sm.writeAudioChunk(Buffer.alloc(8192));
        await goLive(p);
        await vi.advanceTimersByTimeAsync(6000);      // niente PCM, niente progresso

        expect(logs.join('\n')).toMatch(/mix fermo: dal motore del mix non arriva più audio/);
    });

    it('MIX MODE: se il mixer manda audio ma FFmpeg è fermo, il sospetto è la rete', async () => {
        const p = await startSession({ mixMode: true });
        sm.writeAudioChunk(Buffer.alloc(8192));
        await goLive(p);
        for (let i = 0; i < 6; i++) {                  // 6s di PCM che continua ad arrivare
            sm.writeAudioChunk(Buffer.alloc(192_000));
            await vi.advanceTimersByTimeAsync(1000);
        }

        expect(logs.join('\n')).toMatch(/linea ferma: il mix manda audio ma non arriva al server/);
    });

    it('un controllo arrivato in ritardo (standby del computer) non conta come audio fermo', async () => {
        const p = await startSession();
        await goLive(p);
        // L'orologio salta di un minuto senza che i timer girino: è quello che
        // vede il processo principale al risveglio dallo standby.
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(1000);

        expect(stalls).toEqual([]);
        expect(p.stdin.end).not.toHaveBeenCalled();
    });

    it('chi ascolta gli stati e le pause viene avvisato anche senza finestra', async () => {
        const seenStatus: string[] = [];
        const seenStall: Array<number | null> = [];
        sm.setStatusSink((s) => seenStatus.push(s));
        sm.setStallSink((s) => seenStall.push(s));
        sm.setMainWindow({ isDestroyed: () => true } as never);

        const p = await startSession();
        await goLive(p);
        await vi.advanceTimersByTimeAsync(6000);

        expect(seenStatus).toEqual(['connecting', 'connected']);
        expect(seenStall.at(-1)).toBeGreaterThanOrEqual(5);
    });
});

// Le dirette del 16 e 23/11/2026: il mixer sparisce per meno di un secondo e la
// cattura non si riprende. La diretta non deve cadere.
describe('dispositivo audio staccato a diretta avviata', () => {
    const lastCapture = () => h.captures[h.captures.length - 1] as FakeProc;
    /** Diretta in cui anche il dispositivo consegna audio ogni mezzo secondo. */
    const run = async (p: FakeProc, ms: number, device = true) => {
        for (let t = 0; t < ms; t += 500) {
            if (device) lastCapture().stdout.emit('data', Buffer.alloc(96_000));
            say(p, PROGRESS);
            await vi.advanceTimersByTimeAsync(500);
        }
    };
    const written = (p: FakeProc) => p.stdin.write.mock.calls.reduce((n, [b]) => n + (b as Buffer).length, 0);

    // 0.10.6: due guasti, due nomi. Il 23/11/2026 il registro non li distingueva.
    it('mixer staccato: nel registro «mixer scollegato», e la linea non viene accusata', async () => {
        const p = await startSession();
        await run(p, 3000);
        await run(p, 4000, false);

        const text = logs.join('\n');
        expect(text).toMatch(/mixer scollegato: il dispositivo audio "Microfono USB"/);
        expect(text).not.toMatch(/linea ferma|linea lenta/);
        expect(stalls).toEqual([]);                      // il silenzio esce: niente fermo della linea
    });

    it('linea ferma con il mixer che consegna: avviso con la causa «linea» per gli allarmi', async () => {
        const seen: Array<[number | null, string | undefined]> = [];
        sm.setStallSink((s, kind) => seen.push([s, kind]));
        const p = await startSession();
        await run(p, 3000);
        for (let i = 0; i < 14; i++) {
            lastCapture().stdout.emit('data', Buffer.alloc(96_000));
            await vi.advanceTimersByTimeAsync(500);
        }

        expect(seen.find(([s]) => s !== null)).toEqual([5, 'line']);
        expect(sources).toEqual([]);
    });

    it('la riga di progresso stampata uscendo dopo un -10054 non è annunciata come pausa', async () => {
        const p = await startSession();
        await run(p, 5000);
        await vi.advanceTimersByTimeAsync(4000);         // la rete si ferma
        say(p, 'Error submitting a packet to the muxer: Error number -10054 occurred\n' + PROGRESS);

        expect(logs.join('\n')).not.toMatch(/linea lenta/);
    });

    it('una pausa vera della linea dice che è la rete e non il mixer', async () => {
        const p = await startSession();
        await run(p, 5000);                              // confermata, e il monitor ha già visto righe
        await vi.advanceTimersByTimeAsync(3600);
        say(p, PROGRESS);

        expect(logs.join('\n')).toMatch(/linea lenta: l'invio verso il server si è fermato per 4,\d secondi \(il mixer mandava audio: è la rete\)/);
    });

    it('l\'audio della cattura arriva a chi spedisce, che legge PCM e non il dispositivo', async () => {
        const p = await startSession();
        await run(p, 3000);

        expect(p.args.join(' ')).toContain('-f s16le -ar 48000 -ac 2 -i pipe:0');
        expect(p.args).not.toContain('dshow');
        expect(lastCapture().args.join(' ')).toContain('-f dshow -i audio=Microfono USB');
        expect(written(p)).toBe(6 * 96_000);
    });

    it('i blocchi arrivati a metà campione si ricompongono prima di spedirli', async () => {
        const p = await startSession();
        const cap = lastCapture();
        for (const size of [7, 2, 11, 4]) cap.stdout.emit('data', Buffer.alloc(size));
        const sizes = p.stdin.write.mock.calls.map(([b]) => (b as Buffer).length);

        expect(sizes.every((n) => n % 4 === 0)).toBe(true);
        expect(written(p)).toBe(24);
    });

    it('cattura muta: silenzio al ritmo giusto, cattura nuova, stesso collegamento, poi riaggancio', async () => {
        const p = await startSession();
        await run(p, 3000);
        const first = lastCapture();
        const before = written(p);

        await run(p, 4000, false);                       // il dispositivo non consegna più
        expect(h.captures.length).toBeGreaterThan(1);
        expect(taskkills().some(([c]) => String(c).includes(`/pid ${first.pid} `))).toBe(true);
        expect(sources.at(-1)).toBeGreaterThanOrEqual(3);

        await run(p, 1000);                              // è tornato
        expect(sources.at(-1)).toBeNull();
        expect(h.procs).toHaveLength(1);
        expect(p.stdin.end).not.toHaveBeenCalled();
        expect(statuses.at(-1)?.[0]).toBe('connected');
        // Cinque secondi e mezzo passati dall'ultimo conteggio: altrettanto audio spedito.
        const seconds = (written(p) - before) / 192_000;
        expect(seconds).toBeGreaterThan(4.8);
        expect(seconds).toBeLessThan(6.2);
        expect(logs.join('\n')).toMatch(/riagganciato dopo/);
    });

    it('cattura che muore: si riapre senza far cadere la diretta', async () => {
        const p = await startSession();
        await run(p, 3000);
        lastCapture().emit('close', 1);
        await vi.advanceTimersByTimeAsync(600);

        expect(h.captures).toHaveLength(2);
        expect(h.procs).toHaveLength(1);
        expect(statuses.at(-1)?.[0]).toBe('connected');
    });

    it('assente per un minuto: chiude e passa alla riconnessione', async () => {
        const p = await startSession();
        await run(p, 3000);
        await run(p, 62_000, false);

        expect(p.stdin.end).toHaveBeenCalled();
        p.emit('close', 0);
        await flush();
        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
        expect(logs.join('\n')).toMatch(/non risponde da 60 secondi/);
        expect(sources.at(-1)).toBeNull();
    });

    it('dispositivo che non si apre al primo avvio: errore che lo dice', async () => {
        const p = await startSession();
        lastCapture().stderr.emit('data', Buffer.from('Could not find audio only device with name [Microfono USB]'));
        lastCapture().emit('close', 1);
        // Niente audio consegnato: si chiude subito, senza far collegare al server.
        expect(p.stdin.end).not.toHaveBeenCalled();
        expect(senderKills()).toHaveLength(1);
        p.emit('close', 1);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('error');
        expect(statuses.at(-1)?.[1]).toMatch(/non si apre \(Could not find audio only device/);
    });

    it('rete ferma con il dispositivo che consegna: la colpa è della rete', async () => {
        const p = await startSession();
        await run(p, 3000);
        for (let i = 0; i < 14; i++) {                   // audio che arriva, niente progresso
            lastCapture().stdout.emit('data', Buffer.alloc(96_000));
            await vi.advanceTimersByTimeAsync(500);
        }

        expect(logs.join('\n')).toMatch(/linea ferma: il mixer manda audio ma non arriva al server/);
        expect(h.captures).toHaveLength(1);
    });

    it('rete intasata: l\'audio in eccesso si scarta e lo si dice', async () => {
        const p = await startSession();
        await run(p, 3000);
        p.stdin.writableLength = 4 * 1024 * 1024;
        const before = p.stdin.write.mock.calls.length;
        await run(p, 1000);

        expect(p.stdin.write.mock.calls.length).toBe(before);
        expect(logs.join('\n')).toMatch(/ha perso un pezzo d'audio/);
    });

    it('lo stop ferma anche la cattura, e non ne riapre', async () => {
        const p = await startSession();
        await run(p, 3000);
        const cap = lastCapture();
        sm.stop();
        cap.emit('close', 1);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(taskkills().some(([c]) => String(c).includes(`/pid ${cap.pid} `))).toBe(true);
        expect(h.captures).toHaveLength(1);
        expect(p.stdin.end).toHaveBeenCalled();
    });
});

describe('standby del computer', () => {
    it('bloccato per tutta la sessione, rilasciato alla fine', async () => {
        const p = await startSession();
        expect(h.powerStart).toHaveBeenCalledTimes(1);
        expect(sm.isSessionActive()).toBe(true);

        await goLive(p);
        expect(h.powerStart).toHaveBeenCalledTimes(1); // nessun doppio blocco

        sm.stop();
        expect(h.powerStop).toHaveBeenCalledTimes(1);
        expect(sm.isSessionActive()).toBe(false);
    });

    it('resta bloccato durante l\'attesa della riconnessione', async () => {
        const p = await startSession();
        await goLive(p);
        await resetAfter(p, 2000);

        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
        expect(h.powerStop).not.toHaveBeenCalled();
        expect(sm.isSessionActive()).toBe(true);
    });
});

describe('riallineamento dell\'interfaccia', () => {
    it('conserva l\'ultimo stato inviato', async () => {
        const p = await startSession();
        await goLive(p);
        expect(sm.getStatusSnapshot().status).toBe('connected');
    });
});

/** Gli stessi ritardi di StreamManager (5s → 10s → 30s → 60s → 120s). */
const StreamManagerDelays = [5000, 10000, 30000, 60000, 60000, 120000, 120000, 120000, 120000, 120000];

// Righe vere di ffmpeg-static (29/10/2026): server che chiude con un reset a
// diretta avviata, e porta senza servizio.
const TEE_RESET = '[tee @ 0000025e5bb0d880] Slave muxer #0 failed: Error number -10054 occurred, continuing with 1/2 slaves.';
const TEE_UNREACHABLE = [
    '[tcp @ 0000020e1b390400] Connection to tcp://player.example:8005 failed: Error number -138 occurred',
    "[tee @ 0000020e1b2fd880] Slave '[f=mp3]http://player.example:8005/': error opening: Error number -138 occurred",
    '[tee @ 0000020e1b2fd880] Slave muxer #0 failed: Error number -138 occurred, continuing with 1/2 slaves.',
    'size=       0kB time=N/A bitrate=N/A speed=N/A',
].join('\n');
const taskkills = () => h.exec.mock.calls.filter(([cmd]) => String(cmd).startsWith('taskkill'));
/** Solo le chiusure di chi spedisce: le catture (pid 5000+) si chiudono subito, per scelta. */
const senderKills = () => taskkills().filter(([cmd]) => !/\/pid 5\d{3} /.test(String(cmd)));

describe('registrazione locale (muxer tee)', () => {
    it('password errata: il tee che prosegue col solo file non diventa un ON AIR', async () => {
        const p = await startSession({ recordLocal: true });
        say(p, PROGRESS);
        await vi.advanceTimersByTimeAsync(650);
        say(p, TEE_RESET);
        // Il processo viene chiuso, non lasciato a registrare: prima con le buone
        // (la registrazione fin lì resta integra), poi con il kill di riserva.
        expect(p.stdin.end).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3000);
        expect(senderKills()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(2000);
        p.emit('close', 0); // uscita pulita dopo il 'q': la causa è il reset già letto
        await flush();

        expect(statusNames()).not.toContain('connected');
        expect(statusNames()).toContain('error');
        expect(h.httpAuthCheck).toHaveBeenCalledTimes(1);
    });

    it('caduta a diretta avviata: riconnessione, non ON AIR muto', async () => {
        const p = await startSession({ recordLocal: true });
        await goLive(p);
        await liveFor(p, 20_000);
        say(p, TEE_RESET);
        p.emit('close', 1);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
    });

    it('un tentativo di riconnessione con il server ancora giù passa al successivo', async () => {
        const p = await startSession({ recordLocal: true });
        await goLive(p);
        await resetAfter(p, 20_000);
        await vi.advanceTimersByTimeAsync(5000);

        const retry = lastProc();
        expect(retry).not.toBe(p);
        say(retry, TEE_UNREACHABLE);
        retry.emit('close', 1);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
        expect(statuses.at(-1)?.[1]).toMatch(/tentativo 2 di 10/);
        expect(sm.isSessionActive()).toBe(true);
    });

    it('server irraggiungibile al primo collegamento: errore che lo dice', async () => {
        const p = await startSession({ recordLocal: true });
        say(p, TEE_UNREACHABLE);
        p.emit('close', 1);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('error');
        expect(statuses.at(-1)?.[1]).toMatch(/nessuna risposta dal server sulla porta 8005/i);
    });
});

describe('nessuno stato presunto', () => {
    it('server che non risponde: mai ON AIR, tentativo chiuso dopo 15s', async () => {
        const p = await startSession();
        await vi.advanceTimersByTimeAsync(5500); // il punto in cui la 0.8.6 accendeva ON AIR
        expect(statusNames()).toEqual(['connecting']);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(p.stdin.end).toHaveBeenCalled();
        p.emit('close', 0);
        await flush();

        expect(statusNames()).not.toContain('connected');
        expect(statuses.at(-1)?.[0]).toBe('error');
        expect(statuses.at(-1)?.[1]).toMatch(/nessuna trasmissione partita/i);
    });
});

describe('uscita senza errori non richiesta', () => {
    it('a diretta avviata (dispositivo sparito) è una caduta: riconnessione', async () => {
        const p = await startSession();
        await goLive(p);
        p.emit('close', 0);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('reconnecting');
        expect(logs.join('\n')).toMatch(/sorgente audio si è interrotta/);
    });

    it('al primo collegamento è un errore visibile, non "Ready"', async () => {
        const p = await startSession();
        p.emit('close', 0);
        await flush();

        expect(statuses.at(-1)?.[0]).toBe('error');
    });
});

describe('arresto chiesto dall\'utente', () => {
    it('pulito: fine di stdin a FFmpeg, taskkill solo se non esce entro 3s', async () => {
        const p = await startSession();
        await goLive(p);
        sm.stop();

        expect(p.stdin.end).toHaveBeenCalled();
        expect(statuses.at(-1)?.[0]).toBe('disconnected');
        expect(senderKills()).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(3000);
        expect(senderKills()).toHaveLength(1);
    });

    it('in MIX MODE non si apre nessuna cattura', async () => {
        const p = await startSession({ mixMode: true });
        sm.writeAudioChunk(Buffer.alloc(8192));
        sm.stop();

        expect(p.stdin.end).toHaveBeenCalled();
        expect(h.captures).toHaveLength(0);
    });

    it('un nuovo avvio chiude subito il processo ancora in chiusura', async () => {
        const p = await startSession();
        await goLive(p);
        sm.stop();
        await startSession();

        expect(taskkills().some(([cmd]) => String(cmd).includes(`/pid ${p.pid} `))).toBe(true);
    });
});

describe('volume in diretta', () => {
    it('il canale azmq ascolta solo sul computer, non sulla rete locale', async () => {
        h.portFree.mockResolvedValueOnce(true);
        const p = await startSession();
        const af = p.args[p.args.indexOf('-af') + 1];

        expect(af).toContain(String.raw`bind_address='tcp\://127.0.0.1\:5555'`);
    });
});

describe('password con lettere accentate (L10)', () => {
    // AzuraCast passa utente e password, come escono dall'header, alla sua API in
    // JSON e li confronta con l'hash salvato dal pannello web: in UTF-8. In
    // latin-1 "è" diventerebbe un byte non valido e la password non tornerebbe mai.
    const basicOf = (headers: string) => {
        // Nel tee i ':' dell'header arrivano protetti ("Authorization\\: Basic");
        // la base64 non contiene caratteri da proteggere.
        const m = /Authorization\\*: Basic ([A-Za-z0-9+/=]+)/.exec(headers);
        return m ? Buffer.from(m[1], 'base64') : null;
    };

    it('arriva al server in UTF-8, senza registrazione', async () => {
        const p = await startSession({ icecastUser: 'dj', password: 'pàsswörd€' });
        const headers = p.args[p.args.indexOf('-headers') + 1];

        expect(basicOf(headers)).toEqual(Buffer.from('dj:pàsswörd€', 'utf8'));
    });

    it('arriva al server in UTF-8 anche dentro il muxer tee', async () => {
        const p = await startSession({ icecastUser: 'dj', password: 'pàsswörd€', recordLocal: true });
        const tee = p.args[p.args.indexOf('tee') + 1];

        expect(basicOf(tee)).toEqual(Buffer.from('dj:pàsswörd€', 'utf8'));
    });
});

describe("uscita dall'app", () => {
    it("aspetta l'arresto pulito prima di uscire", async () => {
        const p = await startSession();
        await goLive(p);
        let done = false;
        const quitting = sm.stopForQuit().then(() => { done = true; });

        expect(p.stdin.end).toHaveBeenCalled();
        await flush();
        expect(done).toBe(false);

        p.emit('close', 0);
        await quitting;
        expect(done).toBe(true);
        expect(senderKills()).toHaveLength(0);
    });

    it('se FFmpeg non esce, lo chiude comunque dopo 3s', async () => {
        const p = await startSession();
        await goLive(p);
        const quitting = sm.stopForQuit();
        await vi.advanceTimersByTimeAsync(3000);
        await quitting;

        expect(p.stdin.end).toHaveBeenCalled();
    });
});
