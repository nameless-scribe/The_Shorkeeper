import { useEffect, useState } from 'react';
import type { OrbitCatalog, SyncStatus } from '@/shared/orbit';

/** 跨端留言在选择器内使用独立标记，只参与会话同步，不发起推理。 */
export const NOTE = '@note';

interface Props {
  sync?: SyncStatus;
  catalog: OrbitCatalog;
  model: string;
  onChange: (model: string) => void;
  running: boolean;
  cancel: () => Promise<boolean>;
}

function describe(catalog: OrbitCatalog, model: string): string {
  switch (catalog.state) {
    case 'ready':
      if (!catalog.models.length) return '星环尚未配置模型';
      if (model && !catalog.models.includes(model)) return '所选模型已不可用';
      if (!catalog.remaining) return '星环今日额度已用完';
      return '今日剩余 ' + catalog.remaining + ' / ' + catalog.dailyLimit + ' 次 · 外部 ¥0';
    case 'loading': return '正在读取星环模型…';
    case 'denied': return '请在星环设备管理中允许使用模型';
    case 'error': return '模型目录读取失败，正在重试';
    default: return '星环离线';
  }
}

export function OrbitPicker({ catalog, model, onChange, running, cancel, sync }: Props) {
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  useEffect(() => {
    if (!running) {
      setPending(false);
      setUnconfirmed(false);
    }
  }, [running]);

  const active = sync?.state === 'active';
  const note = model === NOTE;
  const local = sync?.state === 'private';
  if (!model && catalog.state === 'off' && !active) return null;
  const models = !local && catalog.state === 'ready' ? catalog.models : [];
  // 等网关确认取消后再结束等待，回执丢失时保留重试入口。
  const stop = async () => {
    setPending(true);
    setUnconfirmed(false);
    if (!await cancel().catch(() => false)) {
      setUnconfirmed(true);
      setPending(false);
    }
  };
  return (
    <div className="no-drag mx-4 mt-1 shrink-0 text-xs text-keeper-ice/75">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <select aria-label="聊天模型来源" value={model} disabled={running}
          onChange={(event) => onChange(event.target.value)}
          className="min-w-0 max-w-full truncate rounded-xl border border-keeper-cyan/25 bg-keeper-navyDeep px-2 py-1.5 text-keeper-cyan disabled:opacity-60">
          <option value="">独立配置</option>
          {(active || note) && <option value={NOTE} disabled={!active}>跨端留言</option>}
          {model && !note && !models.includes(model) && <option disabled value={model}>星环 · {model}</option>}
          {models.map((id) => <option key={id} value={id}>星环 · {id}</option>)}
        </select>
        {model && running ? (
          <button type="button" className="rounded-xl border border-keeper-cyan/30 px-3 py-1.5 text-keeper-cyan"
            disabled={pending} onClick={() => void stop()}>
            {pending ? '等待确认…' : unconfirmed ? '取消未确认，重试' : '停止生成'}
          </button>
        ) : (
          <span role="status">{local ? '星环私密 · 禁止同步' : note
            ? active ? '仅同步文字 · 不调用模型' : '会话同步不可用'
            : describe(catalog, model)}</span>
        )}
      </div>
      {active && <p className="mt-1 text-[11px] text-keeper-cyan">
        {sync.link === 'online' ? '会话接续' : sync.link === 'offline' ? '离线待同步' : '正在核对权限'}
        {' · 已同步 ' + sync.cursor + ' 条 · 待发 ' + sync.pending + ' 条'}
      </p>}
      {model && !note && <p className="mt-1 text-[11px] leading-relaxed">
        {running ? '停止或完成后可切换会话' : '仅发送本条公开文字至本机 · 不带历史或工具 · 不自动切换'}
      </p>}
    </div>
  );
}
