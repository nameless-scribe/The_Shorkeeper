import { requireBoolean, requireRecord, requireString } from '../shared/ipc-validation';
import {
  isOrbitPairingId, type WatchBoard, type WatchEntry, type WatchOutcome, type WatchPage,
  type WatchPlan, type WatchRule,
} from '../shared/orbit';

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError('星环报价数据不完整');
}

export function watchId(value: unknown): string {
  check(isOrbitPairingId(value));
  return value;
}

function price(value: unknown): number {
  check(typeof value === 'number' && Number.isFinite(value) && value > 0);
  return value;
}

function instant(value: unknown): string {
  check(typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)));
  return value;
}

/** 逐字段校验报价源、提醒渠道和预算，只向界面返回认可的字段，避免直接透传服务端对象。 */
export function watchPlan(raw: unknown, source: WatchPlan['source']): WatchPlan {
  const p = requireRecord(raw);
  check(p.source === source && p.channel === 'inbox' && p.externalBudgetCny === 0);
  const { intervalHours, sourceUrl } = p;
  check(intervalHours === 1 || intervalHours === 6 || intervalHours === 24);
  if (source === 'azure') {
    check(typeof sourceUrl === 'string' && sourceUrl.length <= 1024
      && sourceUrl.startsWith('https://prices.azure.com/api/retail/prices?'));
  } else {
    check(sourceUrl === null);
  }
  const thresholdCny = price(p.thresholdCny);
  check(thresholdCny < 10_000_000 && Number(thresholdCny.toFixed(2)) === thresholdCny);
  return {
    source, sourceUrl, basis: requireString(p.basis, '报价口径', { maxLength: 300 }),
    intervalHours, thresholdCny, notifyFirst: requireBoolean(p.notifyFirst, '首报提醒'),
    channel: 'inbox', externalBudgetCny: 0,
  };
}

const outcomes: WatchOutcome[] = ['running', 'baseline', 'changed', 'unchanged', 'unavailable', 'invalid', 'interrupted'];

/** 规则历史必须属于指定规则，收件箱则只接受带提醒标记的记录。 */
export function watchEntry(raw: unknown, rule: string | null): WatchEntry {
  const e = requireRecord(raw);
  const status = outcomes.find(s => s === e.status);
  check(status && (rule ? e.watchId === rule : e.notice === true));
  const notice = requireBoolean(e.notice, '是否提醒');
  check(notice || e.readAt === null);
  return {
    id: watchId(e.id), watchId: watchId(e.watchId), status, notice,
    previousCny: e.previousCny === null ? null : price(e.previousCny),
    currentCny: e.currentCny === null ? null : price(e.currentCny),
    createdAt: instant(e.createdAt), readAt: e.readAt === null ? null : instant(e.readAt),
  };
}

/** 校验启用状态与下次采样时间是否一致，最近一次检查也必须属于本条规则。 */
export function watchRule(raw: unknown, source: WatchPlan['source']): WatchRule {
  const r = requireRecord(raw);
  const id = watchId(r.id);
  const enabled = requireBoolean(r.enabled, '是否启用');
  check(enabled || r.dueAt === null);
  return {
    id, enabled, plan: watchPlan(r.plan, source), dueAt: enabled ? instant(r.dueAt) : null,
    lastCny: r.lastCny === null ? null : price(r.lastCny),
    latest: r.latest === null ? null : watchEntry(r.latest, id),
  };
}

/** 拒绝页内重复编号和声称有下一页的空页，避免界面沿用相同游标反复请求。 */
export function watchPage(raw: unknown, rule: string | null): WatchPage {
  const p = requireRecord(raw);
  check(Array.isArray(p.entries) && p.entries.length <= 30 && (!p.more || p.entries.length > 0));
  const entries = p.entries.map(e => watchEntry(e, rule));
  check(new Set(entries.map(e => e.id)).size === entries.length);
  return { entries, more: requireBoolean(p.more, '下一页') };
}

/** 核对规则编号唯一，确保每条收件箱提醒都能在本次返回的规则中找到来源。 */
export function watchBoard(raw: Record<string, unknown>): WatchBoard {
  const { source, unread, rules } = raw;
  check(source === 'azure' || source === 'fixture');
  check(typeof unread === 'number' && Number.isSafeInteger(unread) && unread >= 0);
  check(Array.isArray(rules) && rules.length <= 10);
  const rows = rules.map(r => watchRule(r, source));
  const ids = new Set(rows.map(r => r.id));
  const inbox = watchPage(raw.inbox, null);
  check(ids.size === rows.length && inbox.entries.every(e => ids.has(e.watchId)));
  return { source, unread, rules: rows, inbox };
}
