/** 配对和心跳共用的连接状态。unconfirmed 表示已停止上报，但尚未收到匹配的断开回执。 */
export type OrbitState =
  | 'off' | 'connecting' | 'pending' | 'online' | 'retrying' | 'suspended'
  | 'pausing' | 'paused' | 'unconfirmed'
  | 'missing' | 'expired' | 'denied' | 'conflict' | 'invalid';

export type SyncAction = 'start' | 'stop' | 'private' | 'retry';

/** 分别记录本地会话的分享状态和远端连接状态，离线时仍可展示本地待发数及已接续进度。 */
export interface SyncStatus {
  sessionId: string;
  state: 'local' | 'active' | 'closing' | 'closed' | 'conflict' | 'private' | 'another';
  link: 'online' | 'offline' | 'denied' | 'checking' | 'error' | 'different';
  preview: number;
  pending: number;
  cursor: number;
  lastSuccess: number | null;
  suffix: string | null;
  busy: boolean;
}

/** 桌面协议将网页和手机的远端留言统一标为 web，按连续的 revision 合并。 */
export interface SyncChange {
  id: string;
  source: 'desktop' | 'web';
  role: 'assistant' | 'user';
  content: string;
  revision: number;
}

export interface WatchPlan {
  source: 'azure' | 'fixture';
  sourceUrl: string | null;
  basis: string;
  intervalHours: 1 | 6 | 24;
  thresholdCny: number;
  notifyFirst: boolean;
  channel: 'inbox';
  externalBudgetCny: 0;
}

export type WatchOutcome = 'running' | 'baseline' | 'changed' | 'unchanged' | 'unavailable' | 'invalid' | 'interrupted';

export interface WatchEntry {
  id: string;
  watchId: string;
  status: WatchOutcome;
  previousCny: number | null;
  currentCny: number | null;
  createdAt: string;
  readAt: string | null;
  notice: boolean;
}

export interface WatchRule {
  id: string;
  enabled: boolean;
  plan: WatchPlan;
  dueAt: string | null;
  lastCny: number | null;
  latest: WatchEntry | null;
}

export interface WatchPage {
  entries: WatchEntry[];
  more: boolean;
}

export interface WatchBoard {
  source: WatchPlan['source'];
  rules: WatchRule[];
  unread: number;
  inbox: WatchPage;
}

// scope 只用于识别界面操作是否过期，服务端授权编号和设备凭据留在主进程。
export type WatchAction =
  | { type: 'refresh' }
  | { type: 'preview'; scope: string; text: string; notifyFirst: boolean }
  | { type: 'confirm' | 'discard' | 'read'; scope: string; id: string }
  | { type: 'history'; scope: string; watchId: string | null; before: string | null };

export type WatchView =
  | { state: 'denied' | 'offline' | 'error' | 'busy' }
  | (WatchBoard & {
      state: 'ready';
      scope: string;
      proposal?: { id: string; plan: WatchPlan; uncertain: boolean };
      history?: WatchPage;
      notice?: string;
      warning?: string;
    });

export type OrbitCatalog =
  | { state: 'off' | 'offline' | 'denied' | 'error' | 'loading' }
  | { state: 'ready'; models: string[]; dailyLimit: number; remaining: number; maxTokens: number };

export function isOrbitModel(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
}

export type OrbitCheck =
  | { ok: true; origin: string; version: string }
  | { ok: false; reason: 'address' | 'unreachable' };

/** 连接状态通过此快照传给界面，设备只显示编号尾号，待确认时另提供核对码。 */
export interface OrbitSnapshot {
  origin?: string;
  remembered?: boolean;
  storageError?: 'save' | 'load' | 'remove';
  state: OrbitState;
  suffix: string | null;
  verificationCode: string | null;
  confirmed: boolean;
  onlineUntil: number | null;
}

export function isOrbitPairingId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}
