export type OrbitState =
  | 'off' | 'connecting' | 'pending' | 'online' | 'retrying' | 'suspended'
  | 'pausing' | 'paused' | 'unconfirmed'
  | 'missing' | 'expired' | 'denied' | 'conflict' | 'invalid';

export type SyncAction = 'start' | 'stop' | 'private' | 'retry';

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

// scope is an opaque UI revision, never the service grant or device credential.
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

/** Only this display projection crosses the preload boundary. */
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
