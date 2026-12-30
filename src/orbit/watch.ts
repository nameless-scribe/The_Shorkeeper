import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireBoolean, requireRecord, requireString } from '../shared/ipc-validation';
import type { WatchAction, WatchBoard, WatchPlan, WatchView } from '../shared/orbit';
import type { OrbitConnection } from './connection';
import { OrbitHttpError, orbitJson } from './protocol';
import { watchBoard, watchEntry, watchId, watchPage, watchPlan, watchRule } from './watch-data';

type Access = NonNullable<ReturnType<OrbitConnection['deviceAccess']>>;
type Ready = Extract<WatchView, { state: 'ready' }>;
interface Pending {
  requestId: string;
  draft: { text: string; notifyFirst: boolean };
  accepted: WatchPlan;
  uncertain: boolean;
}
interface Binding {
  deviceId: string;
  grantId: string;
  source: WatchPlan['source'];
  scope: string;
  pending?: Pending;
}

/** 按操作类型核对 IPC 入参及字段数量。界面只传提案编号，确认用的规则内容由主进程保管。 */
export function watchAction(raw: unknown): WatchAction {
  const r = requireRecord(raw);
  const count = Object.keys(r).length;
  const { type } = r;
  if (type === 'refresh' && count === 1) return { type };
  const scope = watchId(r.scope);
  if (type === 'preview' && count === 4) {
    return {
      type, scope, text: requireString(r.text, '报价条件', { maxLength: 120 }).trim(),
      notifyFirst: requireBoolean(r.notifyFirst, '首报提醒'),
    };
  }
  if ((type === 'confirm' || type === 'discard' || type === 'read') && count === 3) {
    return { type, scope, id: watchId(r.id) };
  }
  if (type === 'history' && count === 4) {
    return {
      type, scope, watchId: r.watchId === null ? null : watchId(r.watchId),
      before: r.before === null ? null : watchId(r.before),
    };
  }
  throw new TypeError('无效的报价操作');
}

/** 在主进程保管监控授权和待确认提案。界面拿到的 scope 只用于识别操作是否属于当前授权。 */
export class OrbitWatch {
  private binding?: Binding;
  private busy = false;

  constructor(
    private readonly connection: Pick<OrbitConnection, 'deviceAccess'>,
    private readonly send = orbitJson,
  ) {}

  clear(): void {
    this.binding = undefined;
  }

  /** 请求前后都核对连接，丢弃断开或更换配对后才到达的响应。 */
  private async call(access: Access, path: string, grantId?: string, body?: Record<string, unknown>) {
    if (access.signal.aborted) throw new Error('连接已断开');
    const result = await this.send('/monitors' + path, access, access.signal, body, 6000, 96 * 1024,
      { deviceId: access.deviceId, grantId });
    if (access.signal.aborted || this.connection.deviceAccess()?.signal !== access.signal) {
      throw new Error('配对已变更');
    }
    return result;
  }

  /** 设备、授权编号或报价源变化时重新生成操作范围，原预览随旧绑定一起失效。 */
  private async board(access: Access) {
    const response = await this.call(access, '');
    const grantId = watchId(response.grantId);
    const board = watchBoard(response);
    if (this.binding?.deviceId !== access.deviceId || this.binding.grantId !== grantId
        || this.binding.source !== board.source) {
      this.binding = { deviceId: access.deviceId, grantId, source: board.source, scope: randomUUID() };
    }
    return { board, binding: this.binding };
  }

  private view(board: WatchBoard, binding: Binding, extra?: Partial<Pick<Ready, 'history' | 'notice' | 'warning'>>): Ready {
    const p = binding.pending;
    return {
      state: 'ready', ...board, scope: binding.scope, ...extra,
      proposal: p && { id: p.requestId, plan: p.accepted, uncertain: p.uncertain },
    };
  }

  /** 串行处理监控操作。刷新只读取最新数据，确认结果未知时由用户决定是否沿用原提案重试。 */
  async run(action: WatchAction): Promise<WatchView> {
    const access = this.connection.deviceAccess();
    if (!access) return { state: 'offline' };
    if (this.busy) return { state: 'busy' };
    this.busy = true;
    try {
      // 操作前先读最新授权，识别离线期间发生的撤权或重新授权。
      const { board, binding } = await this.board(access);
      if (action.type === 'refresh') return this.view(board, binding);
      if (action.scope !== binding.scope) {
        return this.view(board, binding, { warning: '监控授权已变化，请重新核对后再操作。' });
      }
      try {
        return await this.act(action, access, board, binding);
      } catch (error) {
        const status = error instanceof OrbitHttpError ? error.status : 0;
        if (status === 401 || status === 403 || access.signal.aborted || this.binding !== binding) throw error;
        if (action.type === 'confirm' && binding.pending) {
          if ([409, 429].includes(status)) {
            binding.pending = undefined;
            return this.view(board, binding, { warning: status === 409
              ? '规则重复或提案已变更，请核对已有规则。'
              : '已达到 10 条规则上限，请在星环核对。' });
          }
          // 回执丢失时事务可能已提交。保留原编号及提案内容，防止重试时创建另一条规则。
          binding.pending.uncertain = true;
          return this.view(board, binding);
        }
        const warning = action.type === 'preview' && status === 400
          ? '无法识别该条件，请按示例输入 4 核 8G 年费和检查周期。'
          : action.type === 'read' ? '已读结果未确认，请刷新收件箱核对。' : '未能完成请求，请刷新后重试。';
        return this.view(board, binding, { warning });
      }
    } catch (error) {
      if (access.signal.aborted || !this.connection.deviceAccess()) return { state: 'offline' };
      if (error instanceof OrbitHttpError && (error.status === 403 || error.status === 401)) {
        this.clear();
        return { state: 'denied' };
      }
      return { state: 'error' };
    } finally {
      this.busy = false;
    }
  }

  /** 在已核对的授权范围内处理分页、已读和提案。只有确认操作会将预览提交为正式规则。 */
  private async act(
    action: Exclude<WatchAction, { type: 'refresh' }>, access: Access, board: WatchBoard, binding: Binding,
  ): Promise<Ready> {
    const { grantId, pending } = binding;
    if (action.type === 'history') {
      const query = new URLSearchParams(action.watchId ? { watchId: action.watchId } : { inbox: 'true' });
      if (action.before) query.set('before', action.before);
      const raw = await this.call(access, '/history?' + query, grantId);
      return this.view(board, binding, { history: watchPage(raw, action.watchId) });
    }
    if (action.type === 'read') {
      const raw = await this.call(access, '/inbox/' + action.id + '/read', grantId, {});
      const entry = watchEntry(raw, null);
      if (entry.id !== action.id || !entry.readAt) throw new Error('已读回执不匹配');
      const next = await this.board(access);
      return this.view(next.board, next.binding, next.binding === binding ? { notice: '提醒已标为已读。' } : {});
    }
    if (action.type === 'preview') {
      if (pending) return this.view(board, binding, { warning: '请先处理当前提案。' });
      const draft = { text: action.text, notifyFirst: action.notifyFirst };
      const accepted = watchPlan(await this.call(access, '/preview', grantId, draft), board.source);
      if (accepted.notifyFirst !== draft.notifyFirst) throw new Error('首报选项不匹配');
      binding.pending = { requestId: randomUUID(), draft, accepted, uncertain: false };
      return this.view(board, binding);
    }
    if (!pending || pending.requestId !== action.id) {
      return this.view(board, binding, { warning: '提案已失效，请重新预览。' });
    }
    if (action.type === 'discard') {
      binding.pending = undefined;
      return this.view(board, binding);
    }
    // 使用主进程保存的原始草稿和用户核对过的方案，回执内容一致后才能清除待确认状态。
    const { requestId, draft, accepted } = pending;
    pending.uncertain = true;
    const rule = watchRule(await this.call(access, '', grantId, { requestId, draft, accepted }), board.source);
    if (!isDeepStrictEqual(rule.plan, accepted)) throw new Error('报价回执不匹配');
    binding.pending = undefined;
    const rules = [rule, ...board.rules.filter(r => r.id !== rule.id)];
    return this.view({ ...board, rules }, binding, { notice: '规则已保存，星环将继续定时检查。' });
  }
}
