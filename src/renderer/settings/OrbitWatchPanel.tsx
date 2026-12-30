import { useCallback, useEffect, useRef, useState } from 'react';
import type { WatchAction, WatchEntry, WatchOutcome, WatchPage, WatchPlan, WatchView } from '../../shared/orbit';
import { SettingsSegmented } from './components/SettingsSegmented';
import {
  SETTINGS_INPUT_CLASS, SettingsActionLink, SettingsBadge, SettingsErrorBanner, SettingsField,
  SettingsInlineActions, SettingsLoading, SettingsPanel, SettingsPrimaryButton,
} from './components/settings-ui';

type Ready = Extract<WatchView, { state: 'ready' }>;
type Tab = 'rules' | 'inbox';
type History = { watchId: string | null; page: WatchPage };
const outcomes: Record<WatchOutcome, string> = {
  running: '正在检查', baseline: '首次报价', changed: '报价变化', unchanged: '报价不变',
  unavailable: '来源不可用', invalid: '报价待核实', interrupted: '检查中断',
};
const price = (n: number) => '¥' + n.toFixed(2);
const time = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false });
const condition = (plan: WatchPlan) => '每 ' + plan.intervalHours + ' 小时 · 年费低于 ' + price(plan.thresholdCny);

/** 离线时卸载在线面板并停止轮询，已启用的规则仍由星环服务调度。 */
export function OrbitWatchPanel({ online }: { online: boolean }) {
  if (!online) return (
    <SettingsPanel title="报价监控与收件箱">
      <p className="text-xs leading-relaxed text-keeper-ice/75">设备离线时无法读取报价。已启用的规则仍由星环定时检查。</p>
    </SettingsPanel>
  );
  return <ConnectedWatch />;
}

function ConnectedWatch() {
  const [view, setView] = useState<WatchView>();
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<History>();
  const [tab, setTab] = useState<Tab>('rules');
  const generation = useRef(0);
  const active = useRef(false);
  const scope = useRef('');

  // 串行处理刷新和用户操作，授权范围变化后清空旧历史，避免显示上一份授权的数据。
  const run = useCallback(async (action: WatchAction, background = false) => {
    if (active.current) return;
    const current = ++generation.current;
    active.current = true;
    setBusy(true);
    try {
      const next = await window.shorekeeper.orbit.watch(action);
      if (current !== generation.current) return;
      if (next.state !== 'ready' || next.scope !== scope.current) {
        setHistory(undefined);
        setTab('rules');
        scope.current = next.state === 'ready' ? next.scope : '';
      }
      if (next.state === 'ready' && next.history && action.type === 'history') {
        setHistory({ watchId: action.watchId, page: next.history });
      } else if (action.type === 'read' || !background && action.type === 'refresh') {
        setHistory(undefined);
      }
      setView(next);
    } catch {
      if (current === generation.current) {
        setHistory(undefined);
        setView({ state: 'error' });
      }
    } finally {
      if (current === generation.current) {
        active.current = false;
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    // 将首次读取延迟到下一轮事件循环，避开 StrictMode 初次挂载后的清理和重新挂载。
    const refresh = () => void run({ type: 'refresh' }, true);
    const first = setTimeout(refresh, 0);
    const timer = setInterval(refresh, 10_000);
    return () => {
      generation.current++;
      active.current = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [run]);

  const ready = view?.state === 'ready' ? view : undefined;
  const refresh = <SettingsActionLink disabled={busy} onClick={() => void run({ type: 'refresh' })}>
    {busy ? '正在处理…' : '刷新报价'}
  </SettingsActionLink>;
  return (
    <SettingsPanel title="报价监控与收件箱" badge={ready
      ? <SettingsBadge tone={ready.source === 'fixture' ? 'amber' : 'cyan'}>
        {ready.source === 'fixture' ? '虚构报价' : 'Azure'}
      </SettingsBadge> : undefined} footer={refresh}>
      {!view ? <SettingsLoading /> : !ready ? (
        <p role="status" className="text-xs leading-relaxed text-keeper-ice/80">
          {view.state === 'denied' ? '尚未授权。请在星环网页的设备页开启「监控与收件箱」，然后刷新报价。'
            : view.state === 'offline' ? '设备已断开，重连后将重新读取报价。'
            : view.state === 'busy' ? '正在处理上次请求，请稍后刷新报价。'
            : '暂时无法读取报价，请检查星环服务后刷新。'}
        </p>
      ) : (
        <div className="no-drag min-w-0 space-y-3 break-words text-xs leading-relaxed text-keeper-ice/80">
          <SettingsSegmented<Tab> value={tab} options={[
            { value: 'rules', label: '规则 · ' + ready.rules.length },
            { value: 'inbox', label: '收件箱 · ' + ready.unread },
          ]} onChange={next => {
            if (busy) return;
            setTab(next);
            setHistory(undefined);
          }} />
          {ready.warning && <SettingsErrorBanner message={ready.warning} />}
          {ready.notice && <p role="status" className="text-keeper-cyan">{ready.notice}</p>}
          {history?.watchId && <SettingsActionLink disabled={busy} onClick={() => setHistory(undefined)}>
            返回监控规则
          </SettingsActionLink>}
          {tab === 'rules' && !history ? (
            <Rules key={ready.scope} view={ready} busy={busy} run={run} />
          ) : (
            <Entries view={ready} history={history} busy={busy} run={run} first={() => setHistory(undefined)} />
          )}
        </div>
      )}
    </SettingsPanel>
  );
}

interface Actions {
  view: Ready;
  busy: boolean;
  run: (action: WatchAction) => Promise<void>;
}

/** 展示主进程返回的报价预览，确认和重试都使用同一个提案编号。 */
function Rules({ view, busy, run }: Actions) {
  const { proposal, scope } = view;
  const [text, setText] = useState('');
  const [first, setFirst] = useState(false);
  const [editing, setEditing] = useState(false);
  const plan = proposal?.plan;
  return <>
    {proposal && plan ? (
      <div className="space-y-2 rounded-xl border border-keeper-cyan/25 bg-keeper-cyan/5 p-3">
        <h3 className="text-sm font-medium text-keeper-cyan">核对报价规则</h3>
        <p>{condition(plan)}</p>
        <p>{plan.basis}</p>
        {plan.sourceUrl && <details><summary className="cursor-pointer">查看报价来源</summary>
          <p className="break-all">{plan.sourceUrl}</p></details>}
        <p>通知到星环收件箱 · {plan.notifyFirst ? '首次达标也提醒' : '首次仅记录基线'} · 额外预算 ¥0</p>
        <p>确认后由星环持续检查。暂停或手动检查请前往星环网页。</p>
        {proposal.uncertain && <p role="alert" className="text-amber-200">
          尚未收到确认。请先核对下方规则，重试会沿用原编号 {proposal.id.slice(-8)}。放弃核对不会撤销已保存的规则。
        </p>}
        <SettingsInlineActions>
          <SettingsPrimaryButton className="px-3" disabled={busy} onClick={() => {
            setEditing(false);
            void run({ type: 'confirm', scope, id: proposal.id });
          }}>{proposal.uncertain ? '按原编号重试' : '确认创建'}</SettingsPrimaryButton>
          <SettingsActionLink disabled={busy} onClick={() => void run({ type: 'discard', scope, id: proposal.id })}>
            {proposal.uncertain ? '放弃核对' : '取消提案'}
          </SettingsActionLink>
        </SettingsInlineActions>
      </div>
    ) : editing ? (
      <div className="space-y-3">
        <SettingsField label="报价条件" hint="支持每 1、6 或 24 小时检查。只发送此处填写的条件。">
          <input className={SETTINGS_INPUT_CLASS} value={text} onChange={e => setText(e.target.value)}
            maxLength={120} autoComplete="off" disabled={busy} placeholder="每6小时检查4核8G年费低于500元" />
        </SettingsField>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={first} disabled={busy} onChange={e => setFirst(e.target.checked)}
            className="accent-keeper-cyan" />
          首次达标也提醒
        </label>
        <SettingsInlineActions>
          <SettingsPrimaryButton className="px-3" disabled={busy || !text.trim()}
            onClick={() => void run({ type: 'preview', scope, text, notifyFirst: first })}>预览规则</SettingsPrimaryButton>
          <SettingsActionLink disabled={busy} onClick={() => setEditing(false)}>取消编辑</SettingsActionLink>
        </SettingsInlineActions>
      </div>
    ) : (
      <SettingsPrimaryButton className="w-full" disabled={busy || view.rules.length >= 10}
        onClick={() => setEditing(true)}>{view.rules.length >= 10 ? '已达到 10 条规则上限' : '新建报价提醒'}</SettingsPrimaryButton>
    )}
    {!view.rules.length && <p>还没有监控规则。创建后，守岸人断开也能继续查价。</p>}
    {view.rules.map(rule => (
      <div key={rule.id} className="space-y-1 rounded-xl border border-keeper-silver/15 bg-keeper-navyDeep/30 p-3">
        <p className="font-medium text-keeper-ice">{condition(rule.plan)}</p>
        <p>{rule.lastCny === null ? '暂无有效报价' : '上次报价 ' + price(rule.lastCny)}
          {rule.latest && ' · ' + outcomes[rule.latest.status]}</p>
        <p>{rule.dueAt ? '下次检查 ' + time(rule.dueAt) : '已暂停'}</p>
        <SettingsActionLink disabled={busy} onClick={() => void run({
          type: 'history', scope, watchId: rule.id, before: null,
        })}>检查记录</SettingsActionLink>
      </div>
    ))}
  </>;
}

function Entries({ view, history, busy, run, first }: Actions & { history?: History; first: () => void }) {
  const { scope } = view;
  const watchId = history?.watchId ?? null;
  const page = history?.page ?? view.inbox;
  const rule = view.rules.find(row => row.id === watchId);
  const last = page.entries.at(-1);
  const prices = (row: WatchEntry) => row.currentCny === null ? '未获得新报价'
    : (row.previousCny === null ? '' : price(row.previousCny) + ' → ') + price(row.currentCny);
  return <>
    <p>{rule ? '检查记录 · ' + condition(rule.plan) : '星环收件箱 · 已读状态在授权设备间同步'}</p>
    {history && !watchId && <SettingsActionLink onClick={first} disabled={busy}>返回最新提醒</SettingsActionLink>}
    {!last && <p>{watchId ? '还没有检查记录。' : '暂无报价提醒。'}</p>}
    {page.entries.map(entry => (
      <div key={entry.id} className="space-y-1.5 rounded-xl border border-keeper-silver/15 bg-keeper-navyDeep/30 p-3">
        <p className="text-keeper-ice">{outcomes[entry.status]} · {prices(entry)}</p>
        <p>{time(entry.createdAt)}</p>
        {!watchId && (entry.readAt ? <span className="text-keeper-ice/65">已读</span> :
          <SettingsActionLink disabled={busy} onClick={() => void run({ type: 'read', scope, id: entry.id })}>
            标为已读
          </SettingsActionLink>)}
      </div>
    ))}
    {page.more && last && <SettingsActionLink disabled={busy} onClick={() => void run({
      type: 'history', scope, watchId, before: last.id,
    })}>查看更早记录</SettingsActionLink>}
  </>;
}
