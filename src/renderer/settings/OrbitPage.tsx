import { useEffect, useRef, useState } from 'react';
import { OrbitPairForm } from './OrbitPairForm';
import { OrbitWatchPanel } from './OrbitWatchPanel';
import { SessionSyncPanel } from './SessionSyncPanel';
import { type OrbitSnapshot, type OrbitState } from '../../shared/orbit';
import {
  SettingsActionLink, SettingsBadge, SettingsErrorBanner, SettingsInlineActions,
  SettingsIntro, SettingsLoading, SettingsPageShell, SettingsPanel, SettingsPrimaryButton,
} from './components/settings-ui';

const labels: Record<OrbitState, [string, string]> = {
  off: ['未连接', '请先在星环的设备管理中创建一次性编号。'],
  connecting: ['连接中', '正在联系星环设备服务…'],
  pending: ['待核对', '逐位核对下方 8 位字符。在星环中确认一致后，守岸人将开始发送心跳。'],
  online: ['在线', '每 5 秒发送一次心跳。你可以随时断开，继续独立使用守岸人。'],
  retrying: ['离线', '请检查网络与星环服务。每 5 秒自动重试，其他功能可继续使用。'],
  suspended: ['已挂起', '唤醒后自动核对设备授权。'],
  pausing: ['断开中', '已停止心跳，正在等待星环确认。'],
  paused: ['已断开', '重连时将重新核对设备与各项授权。'],
  unconfirmed: ['断开待确认', '已停止心跳。星环未确认断开，最后一次心跳将在 15 秒内过期。'],
  missing: ['未找到设备', '请检查网络与星环服务，在星环重新创建编号。'],
  expired: ['编号过期', '请在星环创建新编号，并在 5 分钟内完成确认。'],
  denied: ['授权失效', '设备已撤销或凭据无效。已停止上报，如需恢复请重新配对。'],
  conflict: ['状态冲突', '编号已使用或上报顺序冲突。请在星环撤销旧记录，使用新编号。'],
  invalid: ['协议异常', '请检查两端的服务端口和版本，确认后重新配对。'],
};

/** 展示主进程维护的配对与心跳状态，模型、同步和报价的业务授权由星环分别管理。 */
export function OrbitPage() {
  const [snapshot, setSnapshot] = useState<OrbitSnapshot>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const writing = useRef(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const current = generation.current;
      if (!writing.current) {
        try {
          const next = await window.shorekeeper.orbit.get();
          if (!stopped && current === generation.current) {
            setSnapshot(next);
            setError(false);
          }
        } catch {
          if (!stopped && current === generation.current) setError(true);
        }
      }
      if (!stopped) timer = setTimeout(read, 1000);
    };
    void read();
    return () => {
      stopped = true;
      generation.current++;
      clearTimeout(timer);
    };
  }, []);

  /** 写入时暂停轮询并使先前的读取失效，避免旧快照覆盖刚完成的配对或断开操作。 */
  async function change(action: () => Promise<OrbitSnapshot>) {
    if (writing.current) return;
    const current = ++generation.current;
    writing.current = true;
    setBusy(true);
    try {
      const next = await action();
      if (current === generation.current) {
        setSnapshot(next);
        setError(false);
      }
    } catch {
      if (current === generation.current) setError(true);
    } finally {
      writing.current = false;
      if (current === generation.current) setBusy(false);
    }
  }

  if (error) return <SettingsErrorBanner message="无法读取本机连接状态，正在重试。请稍后在星环核对设备列表。" />;
  if (!snapshot) return <SettingsLoading />;

  const { state, suffix, confirmed, verificationCode } = snapshot;
  const [label, hint] = labels[state];
  const paused = state === 'paused' || state === 'unconfirmed';
  const api = window.shorekeeper.orbit;
  return (
    <SettingsPageShell>
      <SettingsIntro>
        配对仅共享设备别名、能力版本和心跳。模型、会话同步和报价监控需在星环设备管理中分别授权。
      </SettingsIntro>
      <SettingsPanel
        title={suffix ? '设备尾号 ' + suffix : '连接星环'}
        badge={<SettingsBadge tone={state === 'online' ? 'green' : state === 'off' || paused ? 'muted' : 'amber'}>
          {label}
        </SettingsBadge>}
      >
        <p role="status" className="text-xs leading-relaxed text-keeper-ice/80">{hint}</p>
        {snapshot.storageError && (
          <SettingsErrorBanner message={snapshot.storageError === 'save' ? '系统加密或保存失败，本次配对仍为临时。'
            : '本机配对记录无法读取或清除。请检查本机存储，也可清除记录后重新配对。'} />
        )}
        {!suffix && snapshot.storageError ? (
          <SettingsActionLink danger disabled={busy} onClick={() => {
            if (window.confirm('清除本机保存的配对？清除后需重新配对。')) void change(api.forget);
          }}>清除本机配对记录</SettingsActionLink>
        ) : !suffix ? (
          <OrbitPairForm busy={busy} onPair={(id, origin) => void change(() => api.pair(id, origin))} />
        ) : (
          <>
            <p className="break-all text-xs text-keeper-ice/80">{snapshot.origin ?? '本机星环'}</p>
            {snapshot.origin && confirmed && (
              <p className="text-xs leading-relaxed text-keeper-ice/65">
                {snapshot.remembered ? '已加密保存配对。重启后请手动重连。' : '退出后需重新配对。可用系统加密在本机记住配对。'}
              </p>
            )}
            {verificationCode && (
              <div className="rounded-xl border border-keeper-cyan/20 bg-keeper-cyan/5 px-2 py-3 text-center">
                <p className="text-xs text-keeper-ice/75">核对码</p>
                <code className="select-all font-mono text-xl tracking-widest text-keeper-cyan">{verificationCode}</code>
              </div>
            )}
            <SettingsInlineActions>
              {confirmed && state !== 'suspended' && (
                <SettingsPrimaryButton className="px-4" disabled={busy || state === 'pausing'}
                  onClick={() => void change(paused ? api.resume : api.pause)}>
                  {paused ? '重新连接' : '断开连接'}
                </SettingsPrimaryButton>
              )}
              {snapshot.origin && state === 'online' && !snapshot.remembered && (
                <SettingsActionLink disabled={busy} onClick={() => void change(api.remember)}>记住配对</SettingsActionLink>
              )}
              {(!confirmed || paused) && (
                <SettingsActionLink danger disabled={busy} onClick={() => {
                  if (window.confirm('清除本机尾号 ' + suffix + ' 的配对凭据？恢复连接需重新配对，请在星环撤销旧编号。')) {
                    void change(api.forget);
                  }
                }}>{confirmed ? '忘记设备' : '取消配对'}</SettingsActionLink>
              )}
            </SettingsInlineActions>
          </>
        )}
      </SettingsPanel>
      <SessionSyncPanel />
      {confirmed && <OrbitWatchPanel key={suffix} online={state === 'online'} />}
      <p className="px-1 text-xs leading-relaxed text-keeper-ice/60">
        星环模型仅接收本次提交的公开文字，不附带历史、文件或人设。未保存的配对会在退出守岸人时清除。要永久撤销授权，请在星环的设备管理中撤销对应编号。
      </p>
    </SettingsPageShell>
  );
}
