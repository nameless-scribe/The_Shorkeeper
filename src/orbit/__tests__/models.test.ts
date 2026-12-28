import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAgentSendPayload } from '../../shared/ipc-validation';
import { OrbitConnection } from '../connection';
import { OrbitModels } from '../models';
import { orbitJson, OrbitHttpError } from '../protocol';

vi.mock('../protocol', async (load) => ({
  ...await load<typeof import('../protocol')>(), orbitJson: vi.fn(),
}));

const request = vi.mocked(orbitJson);
const catalog = { models: ['local/a'], dailyLimit: 3, remaining: 2, maxTokens: 256, externalBudgetCny: 0 };

function connected() {
  const connection = new OrbitConnection();
  const scope = new AbortController();
  const access = { deviceId: randomUUID(), bindingId: randomUUID(), origin: 'https://orbit.example', key: 'fixture', signal: scope.signal };
  vi.spyOn(connection, 'modelAccess').mockReturnValue(access);
  return { client: new OrbitModels(connection), access, scope };
}

afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
});

describe('managed Shorekeeper', () => {
  it('never consults the gateway before an online pairing', async () => {
    const client = new OrbitModels(new OrbitConnection());
    expect(await client.catalog()).toEqual({ state: 'off' });
    await expect(client.complete(randomUUID(), 'local/a', 'test')).rejects.toThrow('不可用');
    expect(request).not.toHaveBeenCalled();
  });

  it('projects only free, well-formed model catalogs', async () => {
    const { client } = connected();
    request.mockResolvedValueOnce({ ...catalog, privateField: 'fixture' });
    expect(await client.catalog()).toEqual({ state: 'ready', models: ['local/a'], dailyLimit: 3, remaining: 2, maxTokens: 256 });
    for (const patch of [{ models: ['x y'] }, { models: ['a', 'a'] }, { remaining: 4 }, { externalBudgetCny: 1 }]) {
      request.mockResolvedValueOnce({ ...catalog, ...patch });
      expect(await client.catalog()).toEqual({ state: 'error' });
    }
    request.mockRejectedValueOnce(new OrbitHttpError(403));
    expect(await client.catalog()).toEqual({ state: 'denied' });
  });

  it('validates the opt-in at the trusted send boundary', () => {
    const send = { sessionId: 'session', message: '公开', orbitModel: 'local/a' };
    expect(parseAgentSendPayload(send)).toEqual({ ...send, attachments: [] });
    for (const patch of [
      { sessionId: undefined }, { orbitModel: '' }, { orbitModel: 1 }, { message: 'a'.repeat(2001) },
      { attachments: [{ relativePath: 'a.txt', originalName: 'a.txt', size: 1 }] },
      { resumeCheckpointId: 'test', message: '确认继续一段' },
    ]) expect(() => parseAgentSendPayload({ ...send, ...patch })).toThrow();
  });

  it('uses only this message and rejects a stale reply or a paid substitution', async () => {
    const { client, access } = connected();
    const requestId = randomUUID();
    const answer = { text: 'ok', promptTokens: 1, completionTokens: 2 };
    const reply = { requestId, model: 'local/a', ...answer, estimatedCostCny: 0 };
    request.mockResolvedValueOnce({ ...reply, privateField: 'fixture' });
    expect(await client.complete(requestId, 'local/a', 'test')).toEqual(answer);
    expect(request.mock.calls[0][1].origin).toBe('https://orbit.example');
    expect(request.mock.calls[0][3]).toEqual({
      requestId, agent: 'shorekeeper', deviceId: access.deviceId, mode: 'managed',
      privacy: 'public', model: 'local/a', message: 'test',
    });
    for (const patch of [{ requestId: randomUUID() }, { model: 'other' }, { estimatedCostCny: 1 }]) {
      request.mockResolvedValueOnce({ ...reply, ...patch }).mockResolvedValueOnce({});
      await expect(client.complete(requestId, 'local/a', 'test')).rejects.toThrow('未确认');
    }
  });

  it('reconciles a lost response with a read and never resubmits it', async () => {
    const { client } = connected();
    const requestId = randomUUID();
    request.mockRejectedValueOnce(new Error('disconnected'));
    request.mockResolvedValueOnce({ requestId, status: 'succeeded' });
    await expect(client.complete(requestId, 'local/a', 'test')).rejects.toThrow('回复未送达');
    expect(request.mock.calls).toHaveLength(2);
    expect(request.mock.calls[1][0]).toContain('/model-runs/' + requestId + '?deviceId=');
    expect(request.mock.calls[1][3]).toBeUndefined();
  });

  it('cancels only pending runs, requires a receipt and never retries inference', async () => {
    const { client } = connected();
    const id = randomUUID();
    let end!: () => void;
    request.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      end = () => reject(new OrbitHttpError(409, true));
    }));
    const run = client.complete(id, 'local/a', 'test');
    expect(await client.cancel(randomUUID())).toBe(false);
    request.mockRejectedValueOnce(new Error('offline'));
    expect(await client.cancel(id)).toBe(false);
    request.mockResolvedValueOnce({ requestId: id, status: 'cancelled' });
    expect(await client.cancel(id)).toBe(true);
    end();
    expect(await run).toBeNull();
    expect(await client.cancel(id)).toBe(false);
    expect(request.mock.calls.filter(([path]) => path === '/model-runs')).toHaveLength(1);
  });
});
