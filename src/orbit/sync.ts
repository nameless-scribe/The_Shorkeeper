import { isSessionRunActive } from '../agent/session-run-lock';
import {
  applyPage, changeSelection, isLocalOnly, makePrivate, pendingPage, savePublicText,
  selectSession, selection, SyncConflict, syncSummary,
} from '../db/repositories/orbit-sync';
import { getActiveSession } from '../session/active';
import { isOrbitPairingId, type SyncAction, type SyncChange, type SyncStatus } from '../shared/orbit';
import type { OrbitConnection } from './connection';
import { OrbitHttpError, orbitJson } from './protocol';

type Access = NonNullable<ReturnType<OrbitConnection['deviceAccess']>>;

function parsePage(value: Record<string, unknown>, share: string, cursor: number): SyncChange[] {
  if (value.sessionId !== share || value.active !== true || !Array.isArray(value.messages)
      || value.messages.length > 10 || value.nextCursor !== cursor + value.messages.length
      || typeof value.more !== 'boolean' || (value.more && !value.messages.length)) throw new SyncConflict();
  return value.messages.map((item: unknown, index) => {
    if (!item || typeof item !== 'object') throw new SyncConflict();
    const { id, source, role, content, revision } = item as Record<string, unknown>;
    if (!isOrbitPairingId(id) || (source !== 'web' && source !== 'desktop')
        || (role !== 'user' && role !== 'assistant') || (source === 'web' && role !== 'user')
        || revision !== cursor + index + 1 || typeof content !== 'string' || !content.trim()
        || content.length > 16384 || content.includes('\0')) throw new SyncConflict();
    return { id, source, role, content, revision };
  });
}

/** One bounded pass per successful heartbeat. The database holds the outbox, never a renderer timer. */
export class OrbitSync {
  private grant?: { deviceId: string; grantId: string; signal: AbortSignal };
  private link: SyncStatus['link'] = 'checking';
  private running = false;
  private controller?: AbortController;
  private again = false;

  constructor(private readonly connection: OrbitConnection) {}

  status(): SyncStatus {
    const session = getActiveSession();
    const summary = syncSummary(session.id);
    const selected = selection();
    const access = this.connection.deviceAccess();
    const state = this.connection.snapshot();
    let link = this.link;
    if (selected && (state.suffix === null || (access && selected.device_id !== access.bindingId))) {
      link = 'different';
    } else if (!access) {
      link = 'offline';
    } else if (link === 'online' && this.grant?.signal !== access.signal) {
      link = 'checking';
    }
    return { ...summary, link, busy: isSessionRunActive(session.id) };
  }

  act(action: SyncAction, id: string, count: number) {
    const current = this.status();
    if (current.sessionId !== id || current.busy) throw new Error('会话已改变或仍有生成任务');
    const selected = selection();
    if (action === 'start') {
      const access = this.connection.deviceAccess();
      if (!access || !this.grant || this.grant.signal !== access.signal || this.link !== 'online') {
        throw new Error('请先在星环授权同步');
      }
      selectSession(id, access.bindingId, this.grant.grantId, count);
    } else if (action === 'private') {
      makePrivate(id);
    } else if (action === 'stop') {
      if (!selected || selected.session_id !== id) throw new Error('会话已变化');
      this.controller?.abort();
      changeSelection(selected.share_id, current.link === 'different' ? 'closed' : 'closing');
    } else if (action === 'retry' && selected?.session_id === id && selected.state === 'conflict') {
      changeSelection(selected.share_id, 'active');
    }
    this.kick();
    return this.status();
  }

  note(id: string, text: string): void {
    const current = this.status();
    if (current.sessionId !== id || current.state !== 'active' || current.busy
        || current.link === 'different' || current.link === 'denied' || current.pending >= 500) {
      throw new Error('请先检查会话同步状态');
    }
    savePublicText(id, 'user', text, true);
    this.kick();
  }

  kick(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    const access = this.connection.deviceAccess();
    if (!access) return;
    const controller = new AbortController();
    this.controller = controller;
    this.running = true;
    const signal = AbortSignal.any([access.signal, controller.signal]);
    void this.pass(access, signal).catch((error: unknown) => {
      if (signal.aborted) return;
      this.link = 'error';
      try {
        const active = selection();
        const same = active && active.device_id === access.bindingId;
        if (error instanceof OrbitHttpError && (error.status === 403 || error.status === 410)) {
          this.grant = undefined;
          this.link = 'denied';
          if (same) changeSelection(active.share_id, 'closed');
        } else if (same && (error instanceof SyncConflict
            || (error instanceof OrbitHttpError && [400, 404, 409].includes(error.status)))) {
          changeSelection(active.share_id, 'conflict');
        }
      } catch {
        console.warn('[orbit] 无法更新会话同步状态，请检查本机数据库');
      }
    }).finally(() => {
      this.running = false;
      this.controller = undefined;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  private async pass(access: Access, signal: AbortSignal) {
    const { deviceId } = access;
    const result = await orbitJson('/sync/access?deviceId=' + deviceId, access, signal);
    if (signal.aborted) return;
    if (!isOrbitPairingId(result.grantId)) throw new SyncConflict();
    const grantId = result.grantId;
    this.grant = { deviceId, grantId, signal: access.signal };
    this.link = 'online';
    const active = selection();
    if (!active || active.device_id !== access.bindingId) return;
    const { share_id: sessionId, session_id: localId, cursor } = active;
    if (active.grant_id !== grantId) {
      changeSelection(sessionId, 'closed');
      return;
    }
    const target = { deviceId, sessionId, grantId };
    if (active.state === 'closing') {
      const reply = await orbitJson('/sync/stop', access, signal, { ...target, privacy: 'public' });
      if (reply.id !== sessionId || reply.active !== false) throw new SyncConflict();
      if (!signal.aborted) changeSelection(sessionId, 'closed');
      return;
    }
    const allowed = () => !signal.aborted && !isSessionRunActive(localId)
      && selection()?.share_id === sessionId && selection()?.state === 'active' && !isLocalOnly(localId);
    if (!allowed()) return;
    if (active.last_success === null) {
      const opened = await orbitJson('/sync/open', access, signal, { ...target, privacy: 'public' });
      if (opened.id !== sessionId || opened.active !== true) throw new SyncConflict();
    }
    // Pull first, including after a lost push response. A closed or deleted copy cannot receive queued text.
    const read = async (from: number) => {
      const path = '/sync/changes?sessionId=' + sessionId + '&deviceId=' + deviceId + '&cursor=' + from + '&limit=10';
      const page = await orbitJson(path, access, signal, undefined, 5000, 1_100_000);
      if (!allowed()) return false;
      const changes = parsePage(page, sessionId, from);
      applyPage(sessionId, from, changes);
      return !page.more;
    };
    if (!allowed() || !await read(cursor) || !allowed()) return;
    const messages = pendingPage(sessionId);
    if (!messages.length) return;
    const receipt = await orbitJson('/sync/push', access, signal, { ...target, messages }, 5000);
    if (!allowed()) return;
    if (receipt.id !== sessionId || receipt.active !== true) throw new SyncConflict();
    await read(selection()!.cursor);
  }
}
