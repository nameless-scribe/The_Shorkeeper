import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { WatchView } from '../../shared/orbit';
import { orbitJson, OrbitHttpError } from '../protocol';
import { OrbitWatch, watchAction } from '../watch';
import { watchBoard, watchPage, watchPlan } from '../watch-data';

const plan = {
  source: 'fixture', sourceUrl: null, basis: '虚构报价 · 东亚', thresholdCny: 500, intervalHours: 6,
  notifyFirst: false, channel: 'inbox', externalBudgetCny: 0,
};
const rule = { id: randomUUID(), plan, enabled: true, dueAt: new Date().toISOString(), lastCny: null, latest: null };
const entry = {
  id: randomUUID(), watchId: rule.id, previousCny: 520, currentCny: 480,
  status: 'changed', notice: true, createdAt: new Date().toISOString(), readAt: null,
};
const board = {
  source: 'fixture', rules: [rule], inbox: { entries: [entry], more: false }, unread: 1,
  grantId: randomUUID(), privateField: 'never-expose',
};
const draft = { text: '每6小时检查4核8G年费低于500元', notifyFirst: false };
function ready(view: WatchView) {
  if (view.state !== 'ready') throw new Error('报价读取失败');
  return view;
}
async function connected() {
  const controller = new AbortController();
  const access = { deviceId: randomUUID(), bindingId: randomUUID(), origin: 'https://orbit.example', key: 'local-fixture', signal: controller.signal };
  const send = vi.fn<typeof orbitJson>().mockResolvedValue(board);
  const client = new OrbitWatch({ deviceAccess: () => access }, send);
  const view = ready(await client.run({ type: 'refresh' }));
  const preview = async () => {
    send.mockResolvedValueOnce(board).mockResolvedValueOnce(plan);
    const next = ready(await client.run({ type: 'preview', scope: view.scope, ...draft }));
    return next.proposal!.id;
  };
  return { client, send, access, controller, scope: view.scope, view, preview };
}

describe('Orbit price monitor', () => {
  it('rejects arbitrary routes, injected plans and malformed arguments before transport', () => {
    for (const input of [
      null, [], { type: 'refresh', key: 'no' }, { type: 'pause', scope: randomUUID() },
      { type: 'preview', scope: randomUUID(), ...draft, text: 'x'.repeat(121) },
      { type: 'preview', scope: randomUUID(), ...draft, notifyFirst: 1 },
      { type: 'read', scope: randomUUID(), id: '../admin' },
      { type: 'history', scope: randomUUID(), watchId: null, before: '1' },
      { type: 'confirm', id: randomUUID(), scope: randomUUID(), accepted: plan },
    ]) expect(() => watchAction(input)).toThrow();
    const ok = { type: 'history', scope: randomUUID(), watchId: rule.id, before: entry.id };
    expect(watchAction(ok)).toEqual(ok);
  });

  it('requires an online connection and keeps grants in the main process', async () => {
    const off = vi.fn<typeof orbitJson>();
    expect(await new OrbitWatch({ deviceAccess: () => null }, off).run({ type: 'refresh' }))
      .toEqual({ state: 'offline' });
    expect(off).not.toHaveBeenCalled();
    const { send, access, view, preview } = await connected();
    expect(send.mock.calls[0][1].origin).toBe(access.origin);
    expect(send.mock.calls[0][6]).toEqual({ deviceId: access.deviceId });
    const snapshot = JSON.stringify(view);
    for (const secret of [access.key, access.deviceId, board.grantId, board.privateField]) {
      expect(snapshot).not.toContain(secret);
    }
    await preview();
    expect(send.mock.calls.at(-1)).toMatchObject({
      0: '/monitors/preview', 3: draft, 6: { deviceId: access.deviceId, grantId: board.grantId },
    });
  });

  it('does not write on preview, discard or a stale confirmation', async () => {
    const { client, preview, scope, send } = await connected();
    const id = await preview();
    expect(ready(await client.run({ type: 'discard', scope, id })).proposal).toBeUndefined();
    expect(ready(await client.run({ type: 'confirm', scope, id })).warning).toContain('失效');
    expect(send.mock.calls.filter(([path, , , body]) => path === '/monitors' && body)).toHaveLength(0);
  });

  it('does not replay writes on refresh and reuses the exact confirmation after a lost reply', async () => {
    const { client, preview, scope, send } = await connected();
    const id = await preview();
    const action = { type: 'confirm' as const, scope, id };
    send.mockResolvedValueOnce(board).mockRejectedValueOnce(new Error('network'));
    expect(ready(await client.run(action)).proposal).toMatchObject({ id, uncertain: true });
    expect(ready(await client.run({ type: 'refresh' })).proposal?.id).toBe(id);
    const creates = () => send.mock.calls.filter(([path, , , body]) => path === '/monitors' && body);
    expect(creates()).toHaveLength(1);
    send.mockResolvedValueOnce(board).mockResolvedValueOnce(rule);
    const result = ready(await client.run(action));
    expect(result.rules).toHaveLength(1);
    expect(result.proposal).toBeUndefined();
    await client.run(action);
    expect(creates().map(c => c[3])).toEqual(Array(2).fill({ draft, accepted: plan, requestId: id }));
  });

  it('invalidates previous previews when the grant changes and hides the board on revocation', async () => {
    const { client, preview, scope, send } = await connected();
    const id = await preview();
    send.mockResolvedValueOnce({ ...board, grantId: randomUUID() });
    const result = ready(await client.run({ type: 'confirm', scope, id }));
    expect(result.scope).not.toBe(scope);
    expect(result.proposal).toBeUndefined();
    expect(send.mock.calls.at(-1)?.[3]).toBeUndefined();
    send.mockRejectedValueOnce(new OrbitHttpError(403));
    expect(await client.run({ type: 'refresh' })).toEqual({ state: 'denied' });
  });

  it('drops a pending proposal on identity cleanup even if a binding is presented again', async () => {
    const { client, preview, scope, send } = await connected();
    const id = await preview();
    client.clear();
    const next = ready(await client.run({ type: 'confirm', id, scope }));
    expect(next.proposal).toBeUndefined();
    expect(next.scope).not.toBe(scope);
    expect(send.mock.calls.at(-1)?.[3]).toBeUndefined();
  });

  it('suppresses simultaneous operations and late replies after disconnection', async () => {
    const { client, controller, scope, send } = await connected();
    const first = client.run({ type: 'read', scope, id: entry.id });
    expect(await client.run({ type: 'read', scope, id: entry.id })).toEqual({ state: 'busy' });
    controller.abort();
    expect(await first).toEqual({ state: 'offline' });
    expect(send.mock.calls.every(call => !call[3])).toBe(true);
  });

  it('pages by the last id and refreshes unread counts only after an acknowledged read', async () => {
    const { client, scope, send } = await connected();
    send.mockResolvedValueOnce(board).mockResolvedValueOnce(board.inbox);
    const view = ready(await client.run({ type: 'history', scope, watchId: rule.id, before: entry.id }));
    expect(send.mock.calls.at(-1)?.[0]).toBe('/monitors/history?watchId=' + rule.id + '&before=' + entry.id);
    expect(view.history?.entries).toEqual([entry]);
    const read = { ...entry, readAt: new Date().toISOString() };
    send.mockResolvedValueOnce(board).mockResolvedValueOnce(read)
      .mockResolvedValueOnce({ ...board, unread: 0, inbox: { entries: [read], more: false } });
    const refreshed = ready(await client.run({ type: 'read', scope, id: entry.id }));
    expect(refreshed.unread).toBe(0);
    expect(refreshed.inbox.entries[0].readAt).toBe(read.readAt);
    send.mockResolvedValueOnce(board).mockRejectedValueOnce(new Error('lost'));
    expect(ready(await client.run({ type: 'read', scope, id: entry.id })).warning).toContain('未确认');
  });

  it('rejects duplicate rows, cross-rule pages, invalid sources, budgets and unexpected shapes', () => {
    expect(() => watchBoard({ ...board, rules: [rule, rule] })).toThrow();
    expect(() => watchBoard({ ...board, inbox: { entries: [entry, entry], more: false } })).toThrow();
    expect(() => watchPage(board.inbox, randomUUID())).toThrow();
    expect(() => watchPage({ entries: [{ ...entry, notice: false }], more: false }, null)).toThrow();
    for (const extra of [{ externalBudgetCny: 1 }, { thresholdCny: NaN }, { intervalHours: 0 },
      { channel: 'sms' }, { sourceUrl: 'file:///test' }, { source: 'azure' }]) {
      expect(() => watchPlan({ ...plan, ...extra }, 'fixture')).toThrow();
    }
  });
});
