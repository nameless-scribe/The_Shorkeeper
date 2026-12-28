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

export type OrbitCatalog =
  | { state: 'off' | 'offline' | 'denied' | 'error' | 'loading' }
  | { state: 'ready'; models: string[]; dailyLimit: number; remaining: number; maxTokens: number };

export function isOrbitModel(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
}

/** Only this display projection crosses the preload boundary. */
export interface OrbitSnapshot {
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
