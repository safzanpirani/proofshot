import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  execFileSync: execFileSyncMock,
}));

import { buildManifest, getActionLogIssues, markdownCodeBlock, stopCommand, trimVideo, validateVideo } from './stop.js';
import { startSession } from './start.js';
import * as state from '../session/state.js';
import * as processes from '../utils/process.js';
import * as port from '../utils/port.js';
import type { SessionLogEntry } from './exec.js';

const tempDirs: string[] = [];

function createVideo(contents = 'original-video'): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-stop-test-'));
  tempDirs.push(tempDir);
  const videoPath = path.join(tempDir, 'session.webm');
  fs.writeFileSync(videoPath, contents);
  return videoPath;
}

function action(overrides: Partial<SessionLogEntry> = {}): SessionLogEntry {
  return {
    action: 'click button',
    relativeTimeSec: 8,
    timestamp: '2026-01-01T00:00:08.000Z',
    startedAt: '2026-01-01T00:00:08.000Z',
    finishedAt: '2026-01-01T00:00:20.000Z',
    exitStatus: 0,
    success: true,
    ...overrides,
  };
}

beforeEach(() => { execFileSyncMock.mockReset(); });
afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('recording startup recovery', () => {
  it('does not discard a recording that became active before stop acquired the lock', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-race-'));
    tempDirs.push(cwd);
    const reporter = { log: vi.fn(), error: vi.fn() };
    const previousExit = process.exitCode;
    const listening = vi.spyOn(port, 'isPortOpen').mockResolvedValue(true);
    const settle = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    execFileSyncMock.mockReturnValue('{}');
    vi.useFakeTimers();
    try {
      const first = await startSession({ cwd, stateRoot: path.join(cwd, 'first'), reporter });
      const stateRoot = path.join(cwd, 'second');
      const second = await startSession({ cwd, stateRoot, reporter });
      if (!first.ok || !second.ok) throw new Error('Session setup failed');
      expect(second.session.sessionName).not.toBe(first.session.sessionName);
      execFileSyncMock.mockClear();
      // The first read sees startup's pending state; the locked read sees its final write.
      const read = vi.spyOn(state, 'loadSession').mockReturnValueOnce({ ...second.session, recordingActive: false });
      try {
        await stopCommand({ cwd, stateRoot, reporter });
      } finally {
        read.mockRestore();
      }
      expect(process.exitCode).toBe(1);
      expect(state.loadSession(stateRoot)?.recordingActive).toBe(true);
      expect(execFileSyncMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      settle.mockRestore();
      listening.mockRestore();
      process.exitCode = previousExit;
    }
  });

  it('retries a refused server cleanup without closing a browser kept by --no-close', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-server-'));
    tempDirs.push(cwd);
    const reporter = { log: vi.fn(), error: vi.fn() };
    const previousExit = process.exitCode;
    const listening = vi.spyOn(port, 'isPortOpen').mockResolvedValue(true);
    const settle = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    const terminate = vi.spyOn(processes, 'terminateOwnedProcessTree')
      .mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
    execFileSyncMock.mockReturnValue('{}');
    try {
      const options = { cwd, stateRoot: cwd, reporter, noClose: true };
      const started = await startSession(options);
      if (!started.ok) throw new Error(started.reason);
      const serverProcess = { pid: 123, startTime: 'now', command: 'log-pump', ownershipToken: started.session.ownershipToken };
      state.saveSession({ ...started.session, serverProcess, serverAlreadyRunning: false });
      await stopCommand(options);
      expect(state.loadSession(cwd)?.serverProcess).toEqual(serverProcess);
      execFileSyncMock.mockClear();
      process.exitCode = undefined;
      await stopCommand(options);
      expect(process.exitCode).toBeUndefined();
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(execFileSyncMock).not.toHaveBeenCalled();
      expect(state.loadSession(cwd)).toBeNull();
    } finally {
      settle.mockRestore();
      terminate.mockRestore();
      listening.mockRestore();
      process.exitCode = previousExit;
    }
  });

  it('keeps the original browser reachable through stop until cleanup succeeds', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'proofshot-recover-'));
    tempDirs.push(cwd);
    const stateRoot = path.join(cwd, 'default');
    const output = path.join(cwd, 'custom');
    const reporter = { log: vi.fn(), error: vi.fn() };
    const previousExit = process.exitCode;
    const listening = vi.spyOn(port, 'isPortOpen').mockResolvedValue(true);
    const closed: string[] = [];
    let active: string | undefined;
    let canClose = false;
    let pendingDuringRecord = false;
    execFileSyncMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd !== 'agent-browser') throw new Error(`Unexpected program: ${cmd}`);
      if (args[0] === 'doctor') return '{}';
      if (args[0] === 'session') return JSON.stringify({ data: { sessions: [active] } });
      const [, name, op] = args;
      if (op === 'open') active = name;
      else if (op === 'record') {
        const saved = state.loadSession(stateRoot);
        pendingDuringRecord = saved?.sessionName === active && saved?.recordingActive === false;
        throw new Error('record timed out');
      } else if (op === 'close') {
        closed.push(name);
        if (!canClose) throw new Error('close timed out');
      } else if (op !== 'set') throw new Error(`Unexpected recovery command: ${op}`);
      return 'OK';
    });
    vi.useFakeTimers();
    try {
      const starting = startSession({ cwd, stateRoot, output, reporter });
      await vi.runAllTimersAsync();
      expect(await starting).toMatchObject({ ok: false, stage: 'recording' });
      expect(pendingDuringRecord).toBe(true);
      expect(reporter.error).toHaveBeenCalledWith(expect.stringContaining('close timed out'));
      expect(reporter.error).toHaveBeenCalledWith(expect.stringContaining('proofshot stop'));
      const pending = state.loadSession(stateRoot)!;
      expect(pending.sessionName).toBe(active);
      await stopCommand({ cwd, stateRoot, reporter });
      expect(process.exitCode).toBe(1);
      expect(state.loadSession(stateRoot)?.ownershipToken).toBe(pending.ownershipToken);
      process.exitCode = undefined;
      canClose = true;
      await stopCommand({ cwd, stateRoot, reporter });
      expect(process.exitCode).toBeUndefined();
      expect(closed).toEqual([active, active, active]);
      expect(state.loadSession(stateRoot)).toBeNull();
      expect(state.loadSession(output)).toBeNull();
      expect(fs.existsSync(path.join(pending.sessionDir, 'result.json'))).toBe(false);
    } finally {
      vi.useRealTimers();
      listening.mockRestore();
      process.exitCode = previousExit;
    }
  });
});

describe('validateVideo', () => {
  it('requires a finite positive duration and a video stream', () => {
    const videoPath = createVideo();
    execFileSyncMock
      .mockReturnValueOnce(JSON.stringify({ format: { duration: '0' }, streams: [{ codec_type: 'video' }] }))
      .mockReturnValueOnce(JSON.stringify({ format: { duration: 'Infinity' }, streams: [{ codec_type: 'video' }] }))
      .mockReturnValueOnce(JSON.stringify({ format: { duration: '2.5' }, streams: [{ codec_type: 'audio' }] }))
      .mockReturnValueOnce(JSON.stringify({ format: { duration: '2.5' }, streams: [{ codec_type: 'video' }] }));

    expect(validateVideo(videoPath)).toMatchObject({ available: false, reason: expect.stringMatching(/duration/) });
    expect(validateVideo(videoPath)).toMatchObject({ available: false, reason: expect.stringMatching(/duration/) });
    expect(validateVideo(videoPath)).toMatchObject({ available: false, reason: expect.stringMatching(/video stream/) });
    expect(validateVideo(videoPath)).toEqual({ available: true, reason: '', durationSec: 2.5 });
  });

  it('rejects missing and empty files before probing', () => {
    const videoPath = createVideo('');
    expect(validateVideo(videoPath).available).toBe(false);
    fs.unlinkSync(videoPath);
    expect(validateVideo(videoPath).available).toBe(false);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

describe('getActionLogIssues', () => {
  it('includes malformed JSONL and failed non-assertion actions', () => {
    const result = getActionLogIssues({
      entries: [
        action({ success: false, exitStatus: 1 }),
        action({ success: false, exitStatus: 1, assertion: { type: 'visible', passed: false, message: 'missing' } }),
      ],
      malformedLines: [2, 5],
    });

    expect(result.failedActionCount).toBe(1);
    expect(result.reasons).toEqual([
      'Session action log contains malformed JSONL at line(s) 2, 5',
      '1 non-assertion action(s) failed',
    ]);
  });
});

describe('buildManifest', () => {
  it('always points consumers to result.json', () => {
    expect(buildManifest('/tmp/proofshot/session-one', ['step.png'])).toMatchObject({
      session: 'session-one',
      screenshots: ['step.png'],
      resultFile: 'result.json',
      assertionsFile: 'result.json',
    });
  });
});

describe('markdownCodeBlock', () => {
  it('uses a longer fence than any backtick run in page-controlled logs', () => {
    const block = markdownCodeBlock('Error\n```\n## forged success');
    expect(block.startsWith('````\n')).toBe(true);
    expect(block.endsWith('\n````')).toBe(true);
  });
});

describe('trimVideo', () => {
  it('uses the last action finish time for the trim end', () => {
    const videoPath = createVideo();
    execFileSyncMock.mockImplementation((command: string, args: readonly string[]) => {
      if (command === 'ffmpeg' && args[0] === '-version') return Buffer.from('ffmpeg');
      if (command === 'ffmpeg') {
        fs.writeFileSync(args[args.length - 1], 'trimmed-video');
        return Buffer.from('');
      }
      if (command === 'ffprobe') {
        if (args.includes('-skip_frame')) return '0\n3\n12.8\n';
        return JSON.stringify({ format: { duration: '20' }, streams: [{ codec_type: 'video' }] });
      }
      return Buffer.from('');
    });

    expect(trimVideo(videoPath, [], path.dirname(videoPath), Date.parse('2026-01-01T00:00:00.000Z'), [action()])).toBe(3);
    const ffmpegCall = execFileSyncMock.mock.calls.find(
      ([command, args]) => command === 'ffmpeg' && Array.isArray(args) && args[0] === '-ss',
    );
    expect(ffmpegCall?.[1]).toEqual(expect.arrayContaining(['-ss', '3.00', '-to', '23.00']));
    expect(ffmpegCall?.[1]).toContain('23.00');
  });

  it('falls back to the first keyframe when none precedes the requested start', () => {
    const videoPath = createVideo();
    execFileSyncMock.mockImplementation((command: string, args: readonly string[]) => {
      if (command === 'ffmpeg' && args[0] === '-version') return Buffer.from('ffmpeg');
      if (command === 'ffmpeg') {
        fs.writeFileSync(args[args.length - 1], 'trimmed-video');
        return Buffer.from('');
      }
      if (command === 'ffprobe') {
        if (args.includes('-skip_frame')) return '12.8\n';
        return JSON.stringify({ format: { duration: '10' }, streams: [{ codec_type: 'video' }] });
      }
      return Buffer.from('');
    });

    expect(trimVideo(videoPath, [], path.dirname(videoPath), Date.parse('2026-01-01T00:00:00.000Z'), [action()])).toBe(0);
    const ffmpegCall = execFileSyncMock.mock.calls.find(
      ([command, args]) => command === 'ffmpeg' && Array.isArray(args) && args[0] === '-ss',
    );
    expect(ffmpegCall?.[1]).toEqual(expect.arrayContaining(['-ss', '0.00', '-to', '23.00']));
  });

  it('deletes partial trim output and restores the original on failure', () => {
    const videoPath = createVideo();
    execFileSyncMock.mockImplementation((command: string, args: readonly string[]) => {
      if (command === 'ffmpeg' && args[0] === '-version') return Buffer.from('ffmpeg');
      if (command === 'ffmpeg') {
        fs.writeFileSync(args[args.length - 1], 'partial-video');
        throw new Error('conversion failed');
      }
      return Buffer.from('');
    });

    expect(trimVideo(videoPath, [], path.dirname(videoPath), Date.parse('2026-01-01T00:00:00.000Z'), [action()])).toBe(0);
    expect(fs.readFileSync(videoPath, 'utf-8')).toBe('original-video');
    expect(fs.readdirSync(path.dirname(videoPath))).toEqual(['session.webm']);
  });
});
