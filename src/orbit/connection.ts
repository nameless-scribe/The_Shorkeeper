import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { OrbitCheck, OrbitSnapshot, OrbitState } from '../shared/orbit';
import type { OrbitIdentity, orbitIdentityStore } from '../config/orbit';
import { checkCloud, cloudOrigin, localOrigin, OrbitHttpError, requestOrbit } from './protocol';

interface Session extends OrbitIdentity {
  claimed: boolean;
  confirmed: boolean;
}

/** 将需要结束本次配对的响应映射为界面状态。网络故障和服务端暂时出错时保留身份等待重连。 */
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

/** 在主进程维护星环配对、心跳和在线租期。恢复已保存的身份后保持暂停，等用户主动重连。 */
export class OrbitConnection {
  private store?: typeof orbitIdentityStore;
  private remembered = false;
  private storageError?: OrbitSnapshot['storageError'];
  private checking?: AbortController;
  private checked?: { origin: string; expires: number };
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
    private readonly probe = checkCloud,
  ) {}

  /** 启动时只加载一次本地身份。解密失败时保留异常状态，防止新配对静默覆盖原记录。 */
  restore(store: typeof orbitIdentityStore): void {
    if (this.store || this.session || this.closing) return;
    this.store = store;
    try {
      const identity = store.load();
      if (!identity) return;
      this.session = { ...identity, claimed: true, confirmed: true };
      this.remembered = true;
      this.state = 'paused';
    } catch {
      this.storageError = 'load';
    }
  }

  /** 仅在用户明确要求且云端配对已在线时保存身份。保存失败不影响本次连接。 */
  remember(): OrbitSnapshot {
    const session = this.session;
    if (!session?.confirmed || !session.origin.startsWith('https:') || this.remembered
        || this.snapshot().state !== 'online' || this.closing) return this.snapshot();
    try {
      if (!this.store) throw new Error();
      this.store.save(session);
      this.remembered = true;
      this.storageError = undefined;
    } catch {
      this.storageError = 'save';
    }
    return this.snapshot();
  }

  /** 匿名核对目标站点并短暂缓存结果。开始新检查时废弃上次请求，避免迟到响应覆盖新站点。 */
  async check(input: string): Promise<OrbitCheck> {
    this.checking?.abort();
    this.checked = undefined;
    if (this.session || this.closing) return { ok: false, reason: 'unreachable' };
    let origin: string;
    try {
      origin = cloudOrigin(input);
    } catch {
      return { ok: false, reason: 'address' };
    }
    const controller = new AbortController();
    this.checking = controller;
    try {
      const version = await this.probe(origin, controller.signal);
      if (controller.signal.aborted) return { ok: false, reason: 'unreachable' };
      this.checked = { origin, expires: Date.now() + 300_000 };
      return { ok: true, origin, version };
    } catch {
      return { ok: false, reason: 'unreachable' };
    }
  }

  /** 为界面生成不含凭据的快照。租期已过或时钟回拨导致剩余时间异常时，暂时显示重连中。 */
  snapshot(): OrbitSnapshot {
    const session = this.session;
    const remaining = this.onlineUntil - Date.now();
    const state = this.state === 'online' && (remaining <= 0 || remaining > 15_000) ? 'retrying' : this.state;
    return {
      state,
      ...(session?.origin.startsWith('https:') && { origin: session.origin, remembered: this.remembered }),
      ...(this.storageError && { storageError: this.storageError }),
      suffix: session?.id.slice(-8) ?? null,
      confirmed: session?.confirmed ?? false,
      verificationCode: session && state === 'pending'
        ? createHash('sha256').update(session.key).digest('hex').slice(0, 8).toUpperCase()
        : null,
      onlineUntil: state === 'online' ? this.onlineUntil : null,
    };
  }

  /** 仅供主进程调用，返回值含设备凭据，禁止通过 IPC 传给渲染进程。 */
  modelAccess() {
    return this.deviceAccess();
  }

  /** 为当前在线身份提供统一的取消信号，断开时让依赖该身份的请求一起失效。 */
  deviceAccess() {
    if (!this.session?.confirmed || this.snapshot().state !== 'online' || this.closing) return null;
    this.modelScope ??= new AbortController();
    const { id, key, origin, bindingId } = this.session;
    return { deviceId: id, key, origin, bindingId, signal: this.modelScope.signal };
  }

  /** 发起一次新配对。云端地址必须与刚核对的站点一致，过期后需重新检查。 */
  pair(id: string, cloud?: string): OrbitSnapshot {
    if (this.closing || this.suspended || this.session || this.storageError) return this.snapshot();
    if (cloud !== undefined && (!this.checked || this.checked.origin !== cloud
        || this.checked.expires <= Date.now())) throw new TypeError('请重新检查星环地址');
    this.checking?.abort();
    this.checked = undefined;
    // 不同站点可能返回相同设备编号。每次配对另建本地绑定，防止继承旧身份的待发消息。
    this.session = {
      id, origin: cloud ?? localOrigin(), bindingId: randomUUID(),
      key: 'dev_' + randomBytes(32).toString('hex'), claimed: false, confirmed: false,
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
    // 只允许取消尚未确认的配对或忘记已暂停的身份，防止迟到的取消操作清除在线连接。
    if (!this.session?.confirmed || this.state === 'paused' || this.state === 'unconfirmed') {
      this.clear('off');
    }
    return this.snapshot();
  }

  /** 挂起时取消在途操作，保留用户主动暂停的状态，唤醒时只恢复系统挂起的连接。 */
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

  /** 退出时尽力发送断开报告。等待超过上限即取消，正常退出保留用户选择记住的配对。 */
  async shutdown(): Promise<void> {
    this.closing = true;
    this.checking?.abort();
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

  /** 停止网络活动并通知各模块丢弃与旧身份绑定的操作。忘记或授权失效时还需删除已保存的身份。 */
  private clear(state: OrbitState): void {
    this.cancel();
    if (!this.closing || state !== 'off') {
      try {
        if (this.remembered || this.storageError) this.store?.remove();
        this.storageError = undefined;
      } catch {
        this.storageError = 'remove';
      }
    }
    this.remembered = false;
    this.session = null;
    this.state = state;
    this.onIdentityCleared?.();
  }

  private start(): void {
    this.cancel();
    this.state = 'connecting';
    if (this.session) void this.sync(this.session);
  }

  /** 驱动一轮认领、等待确认或心跳续期。只在收到匹配的在线回执后通知其他模块。 */
  private async sync(session: Session): Promise<void> {
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    const { id, key, origin } = session;
    try {
      // 首次认领成功后先查询服务端已提交的序号，再发下一次心跳，兼容回执丢失、休眠和重连。
      const presence = session.claimed
        ? await this.send('/' + id + '/status', key, signal, undefined, origin)
        : await this.send('/claim', key, signal, {
          pairingId: id, alias: '守岸人桌面端', capabilityVersion: '1.0',
        }, origin);
      if (signal.aborted) return;
      if ((!session.claimed && presence.status !== 'pending')
          || (session.confirmed && presence.status === 'pending')) throw new OrbitHttpError(400);
      session.claimed = true;
      if (presence.status === 'pending') {
        this.state = 'pending';
      } else {
        session.confirmed = true;
        const sequence = presence.sequence + 1;
        const reply = await this.send('/' + id + '/heartbeat', key, signal, { sequence }, origin);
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

  /** 先停止定时心跳，再用服务端的最新序号报告断开。未收到匹配回执时保留未确认状态。 */
  private async disconnect({ id, key, origin }: Session): Promise<void> {
    this.cancel();
    this.state = 'pausing';
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    try {
      const current = await this.send('/' + id + '/status', key, signal, undefined, origin);
      if (signal.aborted) return;
      const sequence = current.sequence + 1;
      const reply = await this.send('/' + id + '/disconnect', key, signal, { sequence }, origin);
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
