import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isOrbitPairingId } from '../../shared/orbit';
import { OrbitConnection } from '../connection';
import { OrbitHttpError, type OrbitPresence, type requestOrbit } from '../protocol';

const pending: OrbitPresence = { status: 'pending', sequence: 0, onlineUntil: null };
const offline = (sequence: number): OrbitPresence => ({ status: 'offline', sequence, onlineUntil: null });
const online = (sequence: number): OrbitPresence => ({ status: 'online', sequence, onlineUntil: Date.now() + 15_000 });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('Orbit desktop pairing', () => {
  it('clears identity-bound actions when the pairing is forgotten', () => {
    const clear = vi.fn();
    const client = new OrbitConnection(vi.fn<typeof requestOrbit>().mockResolvedValue(pending), undefined, clear);
    client.pair(randomUUID());
    client.forget();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('accepts only UUID input and exposes no bearer or full identifier to the renderer', async () => {
    const id = randomUUID();
    expect(isOrbitPairingId(id)).toBe(true);
    for (const bad of [null, {}, [id], 45, id + '/status', 'http://localhost', ' ' + id, 'dev_' + '0'.repeat(64)]) {
      expect(isOrbitPairingId(bad)).toBe(false);
    }
    const send = vi.fn<typeof requestOrbit>().mockResolvedValue(pending);
    const client = new OrbitConnection(send);
    expect(client.snapshot().state).toBe('off');
    expect(send).not.toHaveBeenCalled();
    client.pair(id);
    client.pair(randomUUID());
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    const [path, key, , body] = send.mock.calls[0];
    expect(path).toBe('/claim');
    expect(body).toEqual({ pairingId: id, alias: '守岸人桌面端', capabilityVersion: '1.0' });
    expect(client.snapshot()).toEqual({
      suffix: id.slice(-8), state: 'pending', confirmed: false, onlineUntil: null,
      verificationCode: createHash('sha256').update(key).digest('hex').slice(0, 8).toUpperCase(),
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(send.mock.calls.slice(1).every(([url]) => url === '/' + id + '/status')).toBe(true);
    client.forget();
    await vi.advanceTimersByTimeAsync(6000);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('reconciles a committed heartbeat whose response was lost, without duplicating the claim', async () => {
    const id = randomUUID();
    const send = vi.fn<typeof requestOrbit>()
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(offline(0))
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce(online(1))
      .mockResolvedValueOnce(online(2));
    const client = new OrbitConnection(send);
    client.pair(id);
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.snapshot().state).toBe('retrying');
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.snapshot().state).toBe('online');
    expect(send.mock.calls[3][0]).toBe('/' + id + '/status');
    expect(send.mock.calls[4][3]).toEqual({ sequence: 2 });
    expect(new Set(send.mock.calls.map(call => call[1])).size).toBe(1);
    vi.setSystemTime(Date.now() + 15000);
    expect(client.snapshot().state).toBe('retrying');
  });

  it('discards late results from an aborted pairing even after a new attempt', async () => {
    let finish!: (value: OrbitPresence) => void;
    const send = vi.fn<typeof requestOrbit>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new OrbitHttpError(404));
    const client = new OrbitConnection(send);
    client.pair(randomUUID());
    client.forget();
    expect(send.mock.calls[0][2].aborted).toBe(true);
    client.pair(randomUUID());
    finish(pending);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.snapshot().state).toBe('missing');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never resumes a manual pause on wake and retries only on request after a lost disconnect', async () => {
    const send = vi.fn<typeof requestOrbit>()
      .mockResolvedValueOnce(pending).mockResolvedValueOnce(offline(0)).mockResolvedValueOnce(online(1))
      .mockResolvedValueOnce(online(1)).mockRejectedValueOnce(new OrbitHttpError(503))
      .mockResolvedValueOnce(offline(2)).mockResolvedValueOnce(online(3))
      .mockResolvedValueOnce(online(3)).mockResolvedValueOnce(offline(4));
    const client = new OrbitConnection(send);
    client.pair(randomUUID());
    await vi.advanceTimersByTimeAsync(2000);
    client.pause();
    client.pause();
    await vi.advanceTimersByTimeAsync(0);
    client.suspend();
    client.wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.snapshot().state).toBe('unconfirmed');
    expect(send).toHaveBeenCalledTimes(5);
    client.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.snapshot().state).toBe('online');
    await client.shutdown();
    expect(send.mock.calls.at(-1)?.[3]).toEqual({ sequence: 4 });
    expect(client.snapshot().state).toBe('off');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [400, 'invalid'], [401, 'denied'], [403, 'denied'], [404, 'missing'], [409, 'conflict'], [410, 'expired'],
  ])('stops reporting on terminal response %s', async (status, expected) => {
    const send = vi.fn<typeof requestOrbit>().mockResolvedValueOnce(pending)
      .mockRejectedValueOnce(new OrbitHttpError(Number(status)));
    const client = new OrbitConnection(send);
    client.pair(randomUUID());
    await vi.advanceTimersByTimeAsync(2000);
    client.suspend();
    client.wake();
    client.resume();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(client.snapshot()).toMatchObject({ state: expected, suffix: null, verificationCode: null });
  });
});
