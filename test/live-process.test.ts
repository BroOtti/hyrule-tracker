import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiSession } from '../src/gamedata/nx2saria.js';
import { LiveReader } from '../src/main/live.js';
import { findProcesses, openProcess, type GameProcess } from '../src/main/procmem.js';

vi.mock('../src/main/procmem.js', () => ({
  MemoryAccessDenied: Error,
  initMemoryAccess: vi.fn(async () => true),
  findProcesses: vi.fn(),
  openProcess: vi.fn(),
}));

function process(pid: number, image: string): GameProcess {
  return { pid, imagePath: () => image, alive: () => true, regions: () => [], read: () => null, close: vi.fn() };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Longshot process selection', () => {
  it('switches from the launcher to the game when the game starts later', async () => {
    vi.useFakeTimers();
    vi.spyOn(ApiSession, 'open').mockResolvedValue(undefined);
    const launcher = process(10, 'Longshot.exe'), game = process(20, 'longshot-game.exe');
    let gameRunning = false;
    vi.mocked(findProcesses).mockImplementation(async image => image === 'Longshot.exe' ? [launcher.pid] :
      gameRunning && image === 'longshot-game.exe' ? [game.pid] : []);
    vi.mocked(openProcess).mockImplementation(pid => pid === launcher.pid ? launcher : game);
    const onGame = vi.fn(async () => {});
    const reader = new LiveReader({ hints: [], onHint: vi.fn(), onGame, onChange: vi.fn(), onStatus: vi.fn() });
    try {
      await reader.start();
      await reader.refreshNow();
      expect(onGame).toHaveBeenLastCalledWith('Longshot.exe', undefined);
      gameRunning = true;
      await vi.advanceTimersByTimeAsync(4000);
      expect(launcher.close).toHaveBeenCalledOnce();
      expect(onGame).toHaveBeenLastCalledWith('longshot-game.exe', undefined);
    } finally { reader.stop(); }
  });
});
