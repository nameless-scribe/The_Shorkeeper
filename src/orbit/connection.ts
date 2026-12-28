import { createHash, randomBytes } from 'node:crypto';
import type { OrbitSnapshot, OrbitState } from '../shared/orbit';
import { OrbitHttpError, requestOrbit } from './protocol';

interface Session {
  id: string;
  key: string;
  claimed: boolean;
  confirmed: boolean;
}

function terminalState(error: unknown): OrbitState | null {
  if (!(error instanceof OrbitHttpError) || error.status >= 500) return null;
  switch (error.status) {
    case 401:
    case 403: return 'denied';
    case 404: return 'missing';
    case 409: return 'conflict';
    case 410: return 'expired';
    default: return 'invalid';
  }
}

/** One opt-in, process-local identity. No startup I/O or local database dependencies. */
export class OrbitConnection {
  private session: Session | null = null;
  private state: OrbitState = 'off';
  private onlineUntil = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private modelScope?: AbortController;
  private closing = false;
  private suspended = false;

  constructor(
    private readonly send = requestOrbit,
    private readonly onOnline?: () => void,
    private readonly onIdentityCleared?: () => void,
  ) {}

  snapshot(): OrbitSnapshot {
    const session = this.session;
    const remaining = this.onlineUntil - Date.now();
    const state = this.state === 'online' && (remaining <= 0 || remaining > 15_000) ? 'retrying' : this.state;
    return {
      state,
      suffix: session?.id.slice(-8) ?? null,
      confirmed: session?.confirmed ?? false,
      verificationCode: session && state === 'pending'
        ? createHash('sha256').update(session.key).digest('hex').slice(0, 8).toUpperCase()
        : null,
      onlineUntil: state === 'online' ? this.onlineUntil : null,
    };
  }

  /** Main process only. Never return this capability through IPC. */
  modelAccess() {
    return this.deviceAccess();
  }

  deviceAccess() {
    if (!this.session?.confirmed || this.snapshot().state !== 'online' || this.closing) return null;
    this.modelScope ??= new AbortController();
    return { deviceId: this.session.id, key: this.session.key, signal: this.modelScope.signal };
  }

  pair(id: string): OrbitSnapshot {
    if (this.closing || this.suspended || this.session) return this.snapshot();
    this.session = {
      id, key: 'dev_' + randomBytes(32).toString('hex'), claimed: false, confirmed: false,
    };
    this.start();
    return this.snapshot();
  }

  pause(): OrbitSnapshot {
    if (!this.closing && !this.suspended && this.session?.confirmed && !this.isPaused()) {
      void this.disconnect(this.session);
    }
    return this.snapshot();
  }

  resume(): OrbitSnapshot {
    if (!this.closing && !this.suspended && this.session
        && (this.state === 'paused' || this.state === 'unconfirmed')) this.start();
    return this.snapshot();
  }

  forget(): OrbitSnapshot {
    // A stale cancel from the pairing screen must not silently discard a live session.
    if (!this.session?.confirmed || this.state === 'paused' || this.state === 'unconfirmed') {
      this.clear('off');
    }
    return this.snapshot();
  }

  suspend(): void {
    this.suspended = true;
    if (!this.session || this.closing) return;
    this.cancel();
    if (this.state === 'pausing') this.state = 'unconfirmed';
    if (!this.isPaused()) this.state = 'suspended';
  }

  wake(): void {
    this.suspended = false;
    if (!this.closing && this.state === 'suspended') this.start();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const timeout = setTimeout(() => this.cancel(), 1500);
    try {
      if (this.session?.confirmed && !this.suspended && !this.isPaused()) {
        await this.disconnect(this.session);
      }
    } finally {
      clearTimeout(timeout);
      this.clear('off');
    }
  }

  private isPaused(): boolean {
    return this.state === 'paused' || this.state === 'unconfirmed' || this.state === 'pausing';
  }

  private cancel(): void {
    this.modelScope?.abort();
    this.modelScope = undefined;
    clearTimeout(this.timer);
    this.active?.abort();
    this.active = undefined;
    this.onlineUntil = 0;
  }

  private clear(state: OrbitState): void {
    this.cancel();
    this.session = null;
    this.state = state;
    this.onIdentityCleared?.();
  }

  private start(): void {
    this.cancel();
    this.state = 'connecting';
    if (this.session) void this.sync(this.session);
  }

  private async sync(session: Session): Promise<void> {
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    const { id, key } = session;
    try {
      // Reconcile the committed sequence after each lost response, sleep or reconnect.
      const presence = session.claimed
        ? await this.send('/' + id + '/status', key, signal)
        : await this.send('/claim', key, signal, {
          pairingId: id, alias: '守岸人桌面端', capabilityVersion: '1.0',
        });
      if (signal.aborted) return;
      if ((!session.claimed && presence.status !== 'pending')
          || (session.confirmed && presence.status === 'pending')) throw new OrbitHttpError(400);
      session.claimed = true;
      if (presence.status === 'pending') {
        this.state = 'pending';
      } else {
        session.confirmed = true;
        const sequence = presence.sequence + 1;
        const reply = await this.send('/' + id + '/heartbeat', key, signal, { sequence });
        if (signal.aborted) return;
        if (reply.sequence !== sequence || reply.status !== 'online' || !reply.onlineUntil) {
          throw new OrbitHttpError(400);
        }
        this.onlineUntil = reply.onlineUntil;
        this.state = 'online';
        this.onOnline?.();
      }
    } catch (error) {
      if (signal.aborted) return;
      const terminal = terminalState(error);
      if (terminal) {
        this.clear(terminal);
        return;
      }
      this.modelScope?.abort();
      this.modelScope = undefined;
      this.state = 'retrying';
    }
    this.active = undefined;
    this.timer = setTimeout(() => void this.sync(session), this.state === 'pending' ? 2000 : 5000);
  }

  private async disconnect({ id, key }: Session): Promise<void> {
    this.cancel();
    this.state = 'pausing';
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    try {
      const current = await this.send('/' + id + '/status', key, signal);
      if (signal.aborted) return;
      const sequence = current.sequence + 1;
      const reply = await this.send('/' + id + '/disconnect', key, signal, { sequence });
      if (signal.aborted) return;
      this.state = reply.status === 'offline' && reply.sequence === sequence ? 'paused' : 'unconfirmed';
    } catch (error) {
      if (signal.aborted) return;
      const terminal = terminalState(error);
      if (terminal) this.clear(terminal);
      else this.state = 'unconfirmed';
    } finally {
      if (this.active === controller) this.active = undefined;
    }
  }
}
