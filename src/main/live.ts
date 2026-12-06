// Live source: attaches (read-only) to a running game (Hookshot, Longshot, NX2navi, Rekarina or the
// Fritchii emulator), keeps the progress tables located, and reports when tracked values
// change. NX2Saria answers through its tracker API instead (gamedata/nx2saria.ts), on any
// system. Falls back to nothing (the save files) whenever the game isn't running or isn't
// in the same playthrough. The reading runs in a worker thread (live-worker.ts); LiveSource is its
// stand-in in the main process.
import type { GameDataFile } from '../gamedata/parser.js';
import { locate, readTables, buildLive, fingerprint, matchesReference, sweepRanges, readableRanges, LiveTables, Agreement } from '../gamedata/live.js';
import { MemoryAccessDenied, findProcesses, initMemoryAccess, openProcess, type GameProcess } from './procmem.js';
import { ptraceScope } from './procmem-linux.js';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ApiSession, NX2SARIA_PORT, trackerApiSettings } from '../gamedata/nx2saria.js';
import { NATIVE_EXES, EMULATOR_EXES, REKARINA_EXE } from '../gamedata/saves.js';
import { readRekarinaTables, REKARINA_MAIN_BASE, REKARINA_MIN_ADDRESS, type RekarinaTables } from '../gamedata/rekarina.js';
import type { LiveInfo } from '../shared/types.js';
import { PlayerReader, type LivePlayer } from '../gamedata/player.js';

/**
 * Programs that run the game. Hookshot and its fork Longshot run it as hookshot.exe, its fork HeyListen
 * as bin\HeyListen.exe (bin/hookshot on Linux);
 * NX2navi builds it as Triforce.exe and Project ReLink as bin\relink-game.exe. They map the game
 * at a fixed place. The Fritchii
 * emulator (lichii.exe) puts it somewhere new every run, so it's found by sweeping.
 */
interface GameEntry {
  image: string;
  emulator: boolean;
  /** Runs natively on the host: its tables are anywhere in readable memory, with real host pointers. */
  hostPointers?: boolean;
  /** Rekarina: guest memory at the host addresses themselves, main module at a fixed place (gamedata/rekarina.ts). */
  rekarina?: boolean;
}
/**
 * nxnative (Switch games run natively on a Mac) keeps the game's data in its helper process "dmhost", not in "nxnative".
 * Searched for on macOS only.
 */
const MAC_NATIVE_EXES = process.platform === 'darwin' ? ['dmhost'] : [];
const GAMES: GameEntry[] = [{ image: REKARINA_EXE, emulator: false, rekarina: true },
  ...NATIVE_EXES.map(image => ({ image, emulator: false })),
  ...EMULATOR_EXES.map(image => ({ image, emulator: true })),
  ...MAC_NATIVE_EXES.map(image => ({ image, emulator: true, hostPointers: true }))];
/** NX2Saria's game as its launcher builds it (the installed launcher itself is NX2Saria.exe). */
const NX2SARIA_GAME_EXE = 'ocarina.exe';
const TICK_MS = 500;
/** Link's position is read this often once the main module is known (a few small reads), so the pin follows him. */
const PLAYER_TICK_MS = 50;
const FIND_EVERY_MS = 3000;
/**
 * Where the tables were in Hookshot v2.1.0, Longshot v1.0.0, and NX2navi's Triforce v0.4.0 and
 * Project ReLink (the same address) (host addresses). Only starting points.
 */
const DEFAULT_HINTS = [0x1010_99f4_f418n, 0x1010_7eea_f418n, 0x1010_8bda_f418n];
/** The game's heap: guest 0x10_0000_0000, ~7 GB, mapped at host base 0x1000_0000_0000. */
const HEAP_LO = 0x1010_0000_0000n, HEAP_HI = 0x1011_c000_0000n;
const SWEEP_WINDOW = 64 << 20; // locate() reads twice this per step
/** Steps overlap a little, so tables lying across two windows are still found whole. */
const SWEEP_STEP = BigInt(SWEEP_WINDOW * 2 - (8 << 20));

export interface LiveOptions {
  /** Table addresses found before (hex), newest first. */
  hints: string[];
  onHint(hex: string): void;
  /**
   * A game was attached to: the full path of its exe if the system gave it, and its %APPDATA% when it runs in a
   * Wine/Proton prefix; or, for a game that says it (NX2Saria), the folder of the save it uses.
   */
  onGame?(exe: string | undefined, appData?: string, saveDir?: string): Promise<void>;
  onChange(): void;
  onStatus(): void;
  /** Attaching to (or reading) the game failed; called once per distinct error, not on every retry. */
  onError?(e: unknown): void;
  /** Link moved (or changed scene). Read it with player(). */
  onPlayer?(): void;
  /** Reading Link's position got further or fell back (a line for the error log, to tell why there's no pin). */
  onPlayerStage?(line: string): void;
}

/** Every message the live worker sends to the main process. */
export type FromWorker =
  | { t: 'state'; info: LiveInfo; snapshot: ReturnType<LiveReader['current']>; changed: boolean }
  | { t: 'player'; player: ReturnType<LiveReader['player']> }
  | { t: 'hint'; hex: string }
  | { t: 'game'; id: number; exe?: string; appData?: string; saveDir?: string }
  | { t: 'error'; message: string }
  | { t: 'stage'; line: string }
  | { t: 'refreshed'; id: number };
/** Every message the main process sends to the live worker. */
export type ToWorker =
  | { t: 'ref'; ref: GameDataFile | undefined }
  | { t: 'refresh'; id: number }
  | { t: 'gameDone'; id: number }
  | { t: 'stop' };
export interface WorkerInit { hints: string[]; watchInts: number[]; permanentFlags: number[] }

/** A worker that died is started again after this long. */
const RESTART_MS = 3000;

/**
 * The live source as the main process sees it. The reading itself (LiveReader) runs in a worker thread
 * (live-worker.ts): a search reads up to 128 MB of the game's memory at a time and would freeze the windows.
 */
export class LiveSource {
  info: LiveInfo = { status: 'off' };
  /** Set before start(): the worker gets them when it starts. */
  watchInts = new Set<number>();
  permanentFlags = new Set<number>();
  private worker?: Worker;
  private stopped = true;
  private ref?: GameDataFile;
  private snapshot: ReturnType<LiveReader['current']>;
  private playerNow: ReturnType<LiveReader['player']>;
  private nextId = 0;
  private refreshes = new Map<number, () => void>();
  private restartTimer?: NodeJS.Timeout;

  constructor(private opts: LiveOptions) {}

  async start() {
    this.stopped = false;
    this.spawn();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    const w = this.worker;
    this.worker = undefined;
    // The worker closes the game's handle and exits; one stuck in a long read is ended anyway.
    if (w) { w.postMessage({ t: 'stop' } satisfies ToWorker); setTimeout(() => void w.terminate(), 2000).unref(); }
    this.settleRefreshes();
    this.snapshot = undefined;
    this.playerNow = undefined;
    this.setInfo({ status: 'off' });
  }

  setReference(ref: GameDataFile | undefined) {
    if (this.ref === ref) return;
    this.ref = ref;
    if (!ref) this.snapshot = undefined;
    this.post({ t: 'ref', ref });
  }

  player() { return this.playerNow; }

  current() { return this.info.status === 'live' ? this.snapshot : undefined; }

  refreshNow(): Promise<void> | undefined {
    if (!this.worker) return undefined;
    const id = ++this.nextId;
    return new Promise(resolve => { this.refreshes.set(id, resolve); this.post({ t: 'refresh', id }); });
  }

  private spawn() {
    const init: WorkerInit = { hints: this.opts.hints, watchInts: [...this.watchInts], permanentFlags: [...this.permanentFlags] };
    // Bundled next to main.cjs; a worker can't load its script from inside app.asar, so the build unpacks it.
    const file = path.join(__dirname, 'live-worker.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const w = new Worker(file, { workerData: init });
    this.worker = w;
    if (this.ref) this.post({ t: 'ref', ref: this.ref });
    w.on('message', (m: FromWorker) => { if (this.worker === w) this.onMessage(m); });
    w.on('error', e => this.died(w, e));
    w.on('exit', code => this.died(w, new Error(`The live reader stopped (exit code ${code}).`)));
  }

  /** The worker crashed: say so, drop what it had read, and start a new one in a moment. */
  private died(w: Worker, e: Error) {
    if (this.worker !== w) return;
    this.worker = undefined;
    this.settleRefreshes();
    this.snapshot = undefined;
    if (this.playerNow) { this.playerNow = undefined; this.opts.onPlayer?.(); }
    this.opts.onError?.(e);
    const error = e.message;
    this.setInfo({ status: 'no-game', detail: "Couldn't connect to the game: {error}", detailValues: { error } });
    if (!this.stopped) this.restartTimer = setTimeout(() => { if (!this.stopped && !this.worker) this.spawn(); }, RESTART_MS);
  }

  private onMessage(m: FromWorker) {
    switch (m.t) {
      case 'state':
        this.snapshot = m.snapshot;
        this.setInfo(m.info);
        if (m.changed) this.opts.onChange();
        return;
      case 'player': this.playerNow = m.player; this.opts.onPlayer?.(); return;
      case 'hint': this.opts.hints = [m.hex, ...this.opts.hints.filter(h => h !== m.hex)].slice(0, 4); this.opts.onHint(m.hex); return;
      case 'error': this.opts.onError?.(new Error(m.message)); return;
      case 'stage': this.opts.onPlayerStage?.(m.line); return;
      case 'refreshed': this.refreshes.get(m.id)?.(); this.refreshes.delete(m.id); return;
      case 'game': {
        const done = () => this.post({ t: 'gameDone', id: m.id });
        // The reader waits for this answer: it must come even when following the game fails.
        void (this.opts.onGame?.(m.exe, m.appData, m.saveDir) ?? Promise.resolve())
          .catch(e => this.opts.onError?.(e)).finally(done);
        return;
      }
    }
  }

  private setInfo(info: LiveInfo) {
    const changed = info.status !== this.info.status || info.detail !== this.info.detail ||
      JSON.stringify(info.detailValues) !== JSON.stringify(this.info.detailValues);
    this.info = info;
    if (changed) this.opts.onStatus();
  }

  private post(m: ToWorker) { this.worker?.postMessage(m); }

  private settleRefreshes() {
    for (const resolve of this.refreshes.values()) resolve();
    this.refreshes.clear();
  }
}

/** Finds the game, keeps its progress tables located and reads them. Runs in the live worker (live-worker.ts). */
export class LiveReader {
  info: LiveInfo = { status: 'off' };
  private mem?: GameProcess;
  private attachedImage?: string;
  private tables?: LiveTables;
  private ref?: GameDataFile;
  private timer?: NodeJS.Timeout;
  private playerTimer?: NodeJS.Timeout;
  private lastFind = 0;
  private lastPrint?: string;
  private snapshot?: { data: GameDataFile; atMs: number; resettable: Set<bigint>; resettableKnown?: boolean };
  private emulator = false;
  private hostPointers = false;
  private rekarina = false;
  private rekarinaTables?: RekarinaTables;
  /** Where the sweep is: ranges to search (host [lo, hi)), the current one and the next window's centre. */
  private sweep?: { ranges: [bigint, bigint][]; i: number; at: bigint };
  private sweepPausedUntil = 0;
  /** The save's 64-bit keys when the tables were found: a later save's new keys must show up live too. */
  private keysAtFind?: Set<bigint>;
  /** The permanent flags (opened chests) the save had when the tables were found: same check as keysAtFind. */
  private flagsAtFind?: Set<number>;
  /** Tables found to lag behind the game this run (by their 64-bit key table), skipped by later searches. */
  private stale = new Set<bigint>();
  private inFlight?: Promise<void>;
  private playerReader?: PlayerReader;
  private playerNow?: LivePlayer & { atMs: number };
  private playerStage?: string;
  /** NX2Saria's tracker API, while it answers (instead of reading a process). */
  private api?: ApiSession;
  /** The port NX2Saria's API listens on: its nx2saria.ini can move it from the default. */
  private apiPort = NX2SARIA_PORT;
  /** Reading another process's memory works on this system (Windows). */
  private memoryAccess = false;
  /** Ticks in a row the API gave no data while live: a few are a save being written or loaded. */
  private apiMisses = 0;
  watchInts = new Set<number>();
  /** Bool flags the game never clears (opened chests): one in a newer save but unset live means stale tables. */
  permanentFlags = new Set<number>();

  constructor(private opts: LiveOptions) {}

  async start() {
    // Without memory access (koffi missing on Windows), NX2Saria's tracker API is still read.
    this.memoryAccess = await initMemoryAccess();
    this.set({ status: 'no-game' });
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // Searching for the main module stays on the slow tick; here only the cheap reads once it is known.
    this.playerTimer = setInterval(() => { if (this.mem && this.playerReader?.moduleFound) this.readPlayer(); }, PLAYER_TICK_MS);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.playerTimer) clearInterval(this.playerTimer);
    this.timer = undefined;
    this.playerTimer = undefined;
    this.detach();
    this.set({ status: 'off' });
  }

  /** The latest save: tells types apart and confirms we're looking at the same playthrough. */
  setReference(ref: GameDataFile | undefined) {
    if (this.ref === ref) return;
    this.ref = ref;
    this.lastPrint = undefined;
    if (!ref) this.snapshot = undefined;
  }

  /** Link's latest live position, while a game is attached and it could be read. */
  player() { return this.mem || this.api ? this.playerNow : undefined; }

  /** Live data, only while it matches the reference save. */
  current() { return this.info.status === 'live' ? this.snapshot : undefined; }

  refreshNow() {
    if (!this.timer) return;
    this.lastFind = 0;
    this.sweepPausedUntil = 0;
    return this.tick();
  }

  private set(info: LiveInfo) {
    const changed = info.status !== this.info.status || info.detail !== this.info.detail ||
      JSON.stringify(info.detailValues) !== JSON.stringify(this.info.detailValues);
    this.info = info;
    if (changed) { console.log('[live]', info.status, info.detail ?? ''); this.opts.onStatus(); }
  }

  private detach() {
    this.mem?.close();
    this.mem = undefined;
    this.attachedImage = undefined;
    this.api?.close();
    this.api = undefined;
    this.tables = undefined;
    this.snapshot = undefined;
    this.lastPrint = undefined;
    this.sweep = undefined;
    this.keysAtFind = undefined;
    this.flagsAtFind = undefined;
    this.rekarina = false;
    this.rekarinaTables = undefined;
    this.stale.clear();
    this.sweepPausedUntil = 0;
    this.playerReader = undefined;
    this.playerStage = undefined;
    if (this.playerNow) { this.playerNow = undefined; this.opts.onPlayer?.(); }
  }

  private tick() {
    this.inFlight ??= this.step().catch(e => {
      if (!this.timer) return; // stopped while a request was out
      this.detach();
      const error = String((e as Error)?.message ?? e);
      if (this.info.detailValues?.error !== error) this.opts.onError?.(e);
      this.set({ status: 'no-game', detail: "Couldn't connect to the game: {error}", detailValues: { error } });
    }).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async step() {
    if (this.api && !this.api.alive) { this.detach(); this.set({ status: 'no-game' }); }
    if (this.api) return this.apiStep();
    if (this.mem && !this.mem.alive()) { this.detach(); this.set({ status: 'no-game' }); }
    // The launcher can be running before its game. Retain support for older Longshot builds,
    // but switch away from the launcher when the dedicated game process appears.
    if (this.mem && this.attachedImage === 'Longshot.exe' && Date.now() - this.lastFind >= FIND_EVERY_MS) {
      this.lastFind = Date.now();
      const games = await findProcesses('longshot-game.exe').catch(() => []);
      if (!this.timer) return;
      if (games.length) {
        this.detach();
        this.lastFind = 0;
      }
    }
    if (!this.mem) {
      if (Date.now() - this.lastFind < FIND_EVERY_MS) return;
      this.lastFind = Date.now();
      // NX2Saria answers for itself and needs no memory reading: asked beside the process search, preferred.
      // A failed process search (tasklist) must neither leak the API connection nor keep NX2Saria from being read.
      const [api, found] = await Promise.all([ApiSession.open(this.apiPort),
        this.memoryAccess ? findGame().then(game => ({ game }), (error: unknown) => ({ error })) : undefined]);
      if (!this.timer) { api?.close(); return; }
      if (api) {
        this.api = api;
        this.apiMisses = 0;
        await this.opts.onGame?.(undefined, undefined, api.saveDir); // follow its saves, not another install's
        if (!this.timer || this.api !== api) return;
        return this.apiStep();
      }
      // NX2Saria running without its API answering: say how to turn it on instead of waiting for a game that is open.
      const saria = await this.nx2sariaWithoutApi();
      if (!this.timer) return;
      if (saria) return this.set(saria);
      if (!this.memoryAccess) return this.set({ status: 'unavailable', detail: 'Reading game memory is not available on this system.' });
      if (found && 'error' in found) throw found.error;
      const game = found?.game;
      if (!game) return this.set({ status: 'no-game' });
      try {
        this.mem = openProcess(game.pid);
      } catch (e) {
        if (!(e instanceof MemoryAccessDenied)) throw e;
        // macOS: the game is running but the system won't hand over its task port (task_for_pid).
        // (An existing, already translated message: a macOS-specific one would need every locale file updated.)
        if (process.platform === 'darwin') return this.set({ status: 'unavailable', detail: 'Reading game memory is not available on this system.' });
        // Linux: the game is running but the kernel won't let another program read it (Yama ptrace_scope).
        return this.set(ptraceScope() === 1
          ? { status: 'unavailable', detail: 'Linux blocked reading the game\'s memory. To allow it until the next restart, run {command} in a terminal.', detailValues: { command: 'sudo sysctl kernel.yama.ptrace_scope=0' } }
          : { status: 'unavailable', detail: 'Linux blocked reading the game\'s memory (ptrace_scope {scope}). Only the save files can be followed.', detailValues: { scope: ptraceScope() ?? '?' } });
      }
      this.attachedImage = game.image;
      this.opts.onPlayerStage?.(`Attached to ${game.image} (PID ${game.pid})`);
      this.emulator = !!game.emulator;
      this.hostPointers = !!game.hostPointers;
      this.rekarina = !!game.rekarina;
      // Link's position: only where guest memory sits at a known base (not in emulators). A game running natively
      // on the host (nxnative on macOS), like Rekarina, has guest address 0 at host address 0.
      if (!this.emulator || this.hostPointers) {
        const mem = this.mem;
        this.playerReader = new PlayerReader(mem, () => mem.regions(), this.hostPointers || this.rekarina ? 0n : undefined,
          this.rekarina ? { mainBase: REKARINA_MAIN_BASE, minHeap: REKARINA_MIN_ADDRESS } : {});
      }
      await this.opts.onGame?.(this.mem.imagePath(), this.mem.appData?.());
    }
    if (!this.mem) return;
    // Until the main module is known (searching for it takes a while); then the player timer reads Link.
    if (!this.playerReader?.moduleFound) this.readPlayer();
    if (!this.ref) return this.set({ status: 'searching', detail: 'Waiting for a save to compare with.' });
    if (this.rekarina) {
      // Rekarina: the tables come straight from its game data manager, checked on every tick.
      const found = readRekarinaTables(this.mem, this.ref, this.rekarinaTables);
      if (!found) {
        this.rekarinaTables = this.tables = undefined;
        this.lastPrint = undefined;
        return this.set({ status: 'waiting', detail: "Couldn't find the progress tables yet. Load your file in the game." });
      }
      this.rekarinaTables = found;
      this.tables = found.tables;
    } else if (!this.tables && !this.find()) return;
    const raw = readTables(this.mem, this.tables!);
    if (!raw) { this.tables = this.rekarinaTables = undefined; this.lastPrint = undefined; return this.set({ status: 'searching' }); }
    const print = fingerprint(this.tables!, raw, this.watchInts);
    // Nothing tracked changed: skip rebuilding (most ticks).
    if (print === this.lastPrint && this.info.status === 'live') return;
    this.publish(print, buildLive(this.tables!, raw, this.ref, this.permanentFlags));
  }

  /**
   * NX2Saria's game is running but its API did not answer. Its nx2saria.ini (beside the game, or one folder up) says
   * whether the API is off or on another port; a new port is tried on the next search. Undefined when it isn't running.
   */
  private async nx2sariaWithoutApi(): Promise<LiveInfo | undefined> {
    const pid = (await findProcesses(NX2SARIA_GAME_EXE).catch(() => []))[0];
    if (!pid) return undefined;
    const settings = this.memoryAccess ? nx2sariaSettings(pid) : undefined;
    if (settings?.on && settings.port !== this.apiPort) {
      this.apiPort = settings.port;
      this.lastFind = 0;
    }
    if (settings?.on) return { status: 'unavailable', detail: "NX2Saria is running, but its tracker API doesn't answer on port {port}. If you just turned it on, restart the game.", detailValues: { port: settings.port } };
    return { status: 'unavailable', detail: 'NX2Saria is running with its tracker API off. Set tracker_api = 1 in nx2saria.ini and restart the game.' };
  }

  /** NX2Saria: Link's place and the game data, from its tracker API. A failed call drops the connection. */
  private async apiStep() {
    const api = this.api!;
    const p = await api.player();
    if (!this.timer || this.api !== api) return;
    if (p) this.setPlayer(p);
    if (!this.ref) return this.set({ status: 'searching', detail: 'Waiting for a save to compare with.' });
    const live = await api.read(this.ref, this.watchInts);
    if (!this.timer || this.api !== api) return;
    if ('none' in live) {
      if (live.none === 'unsupported')
        return this.set({ status: 'waiting', detail: "NX2Saria's tracker API doesn't read this game version's progress." });
      // A save being written or loaded refuses for a moment: stay live a few ticks before saying so.
      if (this.info.status === 'live' && ++this.apiMisses <= 6) return;
      return this.set({ status: 'waiting', detail: "Couldn't find the progress tables yet. Load your file in the game." });
    }
    this.apiMisses = 0;
    if (live.print === this.lastPrint && this.info.status === 'live') return;
    this.publish(live.print, live);
  }

  /** Use a fresh read when it is the same playthrough as the reference save. */
  private publish(print: string, live: { data: GameDataFile; agreement: Agreement[]; resettable: Set<bigint>; resettableKnown?: boolean; missing?: bigint[]; missingFlags?: number[] }) {
    // A save made after the tables were found has Skulltulas, heart pieces or opened chests these tables never got:
    // they are a copy the game doesn't keep up to date. Drop them and look for the current one; the save covers the meantime.
    const behind = this.tables && this.keysAtFind ? (live.missing ?? []).filter(k => !this.keysAtFind!.has(k)) : [];
    const behindFlags = this.tables && this.flagsAtFind ? (live.missingFlags ?? []).filter(h => !this.flagsAtFind!.has(h)) : [];
    if ((behind.length || behindFlags.length) && this.tables) {
      this.opts.onError?.(new Error(`Live tables at 0x${this.tables.b64.start.toString(16)} lag behind the save (${behind.length} new keys, ${behindFlags.length} new flags missing); searching again.`));
      this.stale.add(this.tables.b64.start);
      this.tables = undefined;
      this.snapshot = undefined;
      this.lastPrint = undefined;
      return this.set({ status: 'searching' });
    }
    if (!matchesReference(live.agreement)) {
      this.snapshot = undefined;
      this.lastPrint = undefined;
      return this.set({ status: 'waiting', ...describeMismatch(live.agreement) });
    }
    const wasLive = this.info.status === 'live';
    this.set({ status: 'live' });
    if (print !== this.lastPrint || !wasLive) {
      this.lastPrint = print;
      this.snapshot = { data: live.data, atMs: Date.now(), resettable: live.resettable, resettableKnown: live.resettableKnown !== false };
      this.opts.onChange();
    }
  }

  private readPlayer() {
    const reader = this.playerReader;
    const p = reader?.read();
    // 'scanning' comes back every rescan: only the outcomes are worth a log line.
    if (reader && reader.stage !== 'scanning' && reader.stage !== this.playerStage) {
      this.playerStage = reader.stage;
      this.opts.onPlayerStage?.(`Link's position: ${reader.stage} (guest base 0x${reader.base.toString(16)}${reader.stage === 'no-module' ? `; ${reader.scanInfo}` : ''})`);
    }
    if (p) this.setPlayer(p);
  }

  private setPlayer(p: LivePlayer) {
    const prev = this.playerNow;
    const moved = !prev || prev.scene !== p.scene || Math.abs(prev.pos.x - p.pos.x) > 0.05 ||
      Math.abs(prev.pos.y - p.pos.y) > 0.05 || Math.abs(prev.pos.z - p.pos.z) > 0.05 || Math.abs(prev.pos.yaw - p.pos.yaw) > 2;
    if (!moved) return;
    this.playerNow = { ...p, atMs: Date.now() };
    this.opts.onPlayer?.();
  }

  /**
   * Try the saved hints, then the defaults, then sweep one window per tick: the recomps'
   * heap, or an emulator's mapped memory (biggest blocks first).
   */
  private find(): boolean {
    const mem = this.mem!, ref = this.ref!;
    if (Date.now() < this.sweepPausedUntil) return false;
    if (this.sweep === undefined) {
      // After a full sweep found nothing, stay "waiting" rather than flicker back.
      if (this.info.status !== 'waiting') this.set({ status: 'searching' });
      const hints = [...new Set([...this.opts.hints.map(h => BigInt('0x' + h)), ...DEFAULT_HINTS])];
      // Exact spots first (cheap), then a wider window around each. An emulator's memory
      // moves every run, so only a tracker restart during the same run hits a hint there.
      for (const h of hints) { const t = locate(mem, ref, h, 4 << 20, this.hostPointers); if (t && !this.stale.has(t.b64.start)) return this.found(t); }
      if (!this.emulator) for (const h of hints.slice(0, 2)) {
        const t = locate(mem, ref, h, SWEEP_WINDOW, this.hostPointers);
        if (t && !this.stale.has(t.b64.start)) return this.found(t);
      }
      const ranges: [bigint, bigint][] = this.hostPointers
        ? readableRanges(mem.regions())
        : this.emulator
        ? sweepRanges(mem.regions())
        : [[HEAP_LO, HEAP_HI], ...sweepRanges(mem.regions()).filter(([lo, hi]) => hi <= HEAP_LO || lo >= HEAP_HI)];
      this.sweep = { ranges, i: 0, at: (ranges[0]?.[0] ?? 0n) + BigInt(SWEEP_WINDOW) };
    }
    const s = this.sweep;
    const range = s.ranges[s.i];
    if (range) {
      const t = locate(mem, ref, s.at, SWEEP_WINDOW, this.hostPointers);
      if (t && !this.stale.has(t.b64.start)) return this.found(t);
      s.at += SWEEP_STEP;
      if (s.at - BigInt(SWEEP_WINDOW) >= range[1] && s.ranges[++s.i]) s.at = s.ranges[s.i][0] + BigInt(SWEEP_WINDOW);
    }
    if (!s.ranges[s.i]) {
      // Not found anywhere (e.g. still at the title screen). Try again in a bit.
      this.sweep = undefined;
      this.sweepPausedUntil = Date.now() + 10_000;
      this.set({ status: 'waiting', detail: "Couldn't find the progress tables yet. Load your file in the game." });
    }
    return false;
  }

  private found(t: LiveTables): boolean {
    this.tables = t;
    this.keysAtFind = this.ref ? new Set(this.ref.bool64) : undefined;
    this.flagsAtFind = this.ref ? new Set([...this.permanentFlags].filter(h => this.ref!.entries.get(h)?.value === true)) : undefined;
    this.sweep = undefined;
    // The tables showed guest memory somewhere other than the usual base (e.g. under Wine): read Link there too.
    const base = t.location?.checked ? t.location.base : undefined;
    const reader = this.playerReader;
    if (reader && base !== undefined && base !== reader.base && reader.stage !== 'ok') {
      const mem = this.mem!;
      this.playerReader = new PlayerReader(mem, () => mem.regions(), base);
      this.playerStage = undefined;
    }
    const hint = t.records[0].start.toString(16);
    if (hint !== this.opts.hints[0]) { this.opts.hints = [hint, ...this.opts.hints.filter(h => h !== hint)].slice(0, 4); this.opts.onHint(hint); }
    return true;
  }
}

/** The first running game, in the order of GAMES. */
async function findGame(): Promise<{ pid: number; image: string; emulator?: boolean; hostPointers?: boolean; rekarina?: boolean } | undefined> {
  for (const g of GAMES) {
    const pids = await findProcesses(g.image);
    const pid = pids.length > 1 ? largest(pids) : pids[0];
    if (pid) return { pid, image: g.image, emulator: g.emulator, hostPointers: g.hostPointers, rekarina: g.rekarina };
  }
  return undefined;
}

/** The tracker API settings in the nx2saria.ini of the running game, when its exe's folder (or the one above) has one. */
function nx2sariaSettings(pid: number): ReturnType<typeof trackerApiSettings> | undefined {
  let exe: string | undefined;
  let p: GameProcess | undefined;
  try { p = openProcess(pid); exe = p.imagePath(); } catch { return undefined; } finally { p?.close(); }
  if (!exe) return undefined;
  for (const dir of [path.dirname(exe), path.dirname(path.dirname(exe))]) {
    try { return trackerApiSettings(fs.readFileSync(path.join(dir, 'nx2saria.ini'), 'utf8')); } catch { /* not here */ }
  }
  return undefined;
}

/**
 * Several processes with the same name: HeyListen's launcher and its game are both HeyListen.exe.
 * The game is the one holding gigabytes of memory. One that can't be opened counts as empty.
 */
function largest(pids: number[]): number {
  let best = pids[0], most = -1n;
  for (const pid of pids) {
    let p: GameProcess | undefined;
    try {
      p = openProcess(pid);
      const size = p.regions().reduce((sum, r) => sum + r.size, 0n);
      if (size > most) { most = size; best = pid; }
    } catch { /* not readable: keep looking */ } finally { p?.close(); }
  }
  return best;
}

/** A translatable key (source text) plus its values; the window translates it. */
function describeMismatch(a: Agreement[]): Pick<LiveInfo, 'detail' | 'detailValues'> {
  const b = a.find(x => x.type === 'Bool');
  const k = a.find(x => x.type === 'Bool64bitKey');
  const kept = b?.refTrue ? Math.round((100 * b.liveTrueOfRefTrue!) / b.refTrue) : 100;
  return {
    detail: "The game is running, but its progress doesn't match your latest save ({percent}% of flags, {missing} collected objects missing). On the title screen, or a different file?",
    detailValues: { percent: kept, missing: k ? k.checked - k.agree : 0 },
  };
}
