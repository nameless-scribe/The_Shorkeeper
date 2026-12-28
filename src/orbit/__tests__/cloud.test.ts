import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrbitIdentity } from '../../config/orbit';
import { OrbitConnection } from '../connection';
import { checkCloud, cloudOrigin, OrbitHttpError, orbitJson, type requestOrbit } from '../protocol';

const origin = 'https://orbit.example:8443';
const identity = (): OrbitIdentity => ({
  origin, id: randomUUID(), bindingId: randomUUID(), key: 'dev_' + 'a'.repeat(64),
});
const pending = { status: 'pending', sequence: 0, onlineUntil: null } as const;
const offline = { status: 'offline', sequence: 0, onlineUntil: null } as const;
const online = () => ({ status: 'online', sequence: 1, onlineUntil: Date.now() + 15000 } as const);
const store = (value: OrbitIdentity | null = null) => ({
  load: vi.fn(() => value), save: vi.fn(), remove: vi.fn(),
});
const probe = () => vi.fn<typeof checkCloud>().mockResolvedValue('1.0.0-rc.1');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('cloud pairing', () => {
  it('allows a copied web address and rejects ambiguous or insecure origins before I/O', async () => {
    expect(cloudOrigin(' HTTPS://Orbit.example:8443/index.html#/device-center ')).toBe(origin);
    expect(cloudOrigin('https://192.0.2.1:443/')).toBe('https://192.0.2.1');
    const check = probe();
    const client = new OrbitConnection(undefined, undefined, undefined, check);
    for (const address of ['http://192.0.2.1', 'http://127.0.0.1', 'https://user@site', 'https://0127.1',
      'https://x:0', 'https://x:65536', 'https://x?secret', 'https://x/a/..', 'https://x\\a',
      'https://x/#/a?secret', 'https://x\ny', 'https://x/%2f']) {
      expect(await client.check(address)).toEqual({ ok: false, reason: 'address' });
    }
    expect(check).not.toHaveBeenCalled();
    expect(() => orbitJson('/health', { key: 'x', origin: 'http://192.0.2.1' }, new AbortController().signal))
      .toThrow(OrbitHttpError);
  });

  it('rejects unverified, replaced and expired checks without transmitting a claim', async () => {
    const send = vi.fn<typeof requestOrbit>();
    const check = probe();
    const client = new OrbitConnection(send, undefined, undefined, check);
    const id = randomUUID();
    expect(() => client.pair(id, origin)).toThrow();
    await client.check(origin);
    expect(() => client.pair(id, 'https://other.example')).toThrow();
    check.mockRejectedValueOnce(new Error('internal detail'));
    expect(await client.check(origin)).toEqual({ ok: false, reason: 'unreachable' });
    expect(() => client.pair(id, origin)).toThrow();
    await client.check(origin);
    await vi.advanceTimersByTimeAsync(300000);
    expect(() => client.pair(id, origin)).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('never lets a late health response overwrite a newer target', async () => {
    const check = probe();
    let finish!: (version: string) => void;
    check.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const client = new OrbitConnection(undefined, undefined, undefined, check);
    const stale = client.check('https://first.example');
    expect(await client.check(origin)).toMatchObject({ origin, ok: true });
    finish('1.0');
    expect((await stale).ok).toBe(false);
    expect(() => client.pair(randomUUID(), 'https://first.example')).toThrow();
  });

  it('pins all operations to the approved server and saves only on explicit request', async () => {
    const send = vi.fn<typeof requestOrbit>().mockResolvedValueOnce(pending).mockResolvedValueOnce(offline)
      .mockResolvedValueOnce(online()).mockResolvedValueOnce(online())
      .mockResolvedValueOnce({ ...offline, sequence: 2 });
    const vault = store();
    const client = new OrbitConnection(send, undefined, undefined, probe());
    client.restore(vault);
    await client.check(origin);
    const id = randomUUID();
    client.pair(id, origin);
    client.remember();
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.deviceAccess()?.origin).toBe(origin);
    expect(client.modelAccess()?.bindingId).not.toBe(id);
    expect(vault.save).not.toHaveBeenCalled();
    expect((await client.check('https://other.example')).ok).toBe(false);
    const view = client.remember();
    client.remember();
    expect(vault.save).toHaveBeenCalledOnce();
    expect(view.remembered).toBe(true);
    expect(JSON.stringify(view)).not.toContain(send.mock.calls[0][1]);
    await client.shutdown();
    expect(send.mock.calls.every(call => call[4] === origin)).toBe(true);
    expect(vault.remove).not.toHaveBeenCalled();
  });

  it('restores paused, checks status before heartbeat and drops revoked identity', async () => {
    const record = identity();
    const vault = store(record);
    const send = vi.fn<typeof requestOrbit>().mockResolvedValueOnce(offline).mockImplementationOnce(async () => online())
      .mockRejectedValueOnce(new OrbitHttpError(403));
    const client = new OrbitConnection(send);
    client.restore(vault);
    client.wake();
    await vi.advanceTimersByTimeAsync(15000);
    expect(send).not.toHaveBeenCalled();
    expect(client.deviceAccess()).toBeNull();
    client.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls[0][0]).toBe('/' + record.id + '/status');
    expect(client.deviceAccess()).toMatchObject({ key: record.key, bindingId: record.bindingId, origin });
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.snapshot()).toMatchObject({ state: 'denied', suffix: null });
    expect(vault.remove).toHaveBeenCalledOnce();
    expect(client.deviceAccess()).toBeNull();
  });

  it('blocks silent replacement on a damaged record and reports failed removal', () => {
    const vault = store();
    vault.load.mockImplementation(() => { throw new Error('private'); });
    vault.remove.mockImplementationOnce(() => { throw new Error('private'); });
    const send = vi.fn<typeof requestOrbit>();
    const client = new OrbitConnection(send);
    client.restore(vault);
    expect(client.pair(randomUUID()).storageError).toBe('load');
    expect(client.forget().storageError).toBe('remove');
    expect(client.forget().storageError).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
