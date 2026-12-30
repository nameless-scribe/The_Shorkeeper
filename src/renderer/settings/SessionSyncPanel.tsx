import { useRef, useState } from 'react';
import type { SyncAction, SyncStatus } from '@/shared/orbit';
import { useSessionSync } from '../hooks/useSessionSync';
import {
  SettingsActionLink, SettingsBadge, SettingsErrorBanner, SettingsInlineActions,
  SettingsLoading, SettingsPanel, SettingsPrimaryButton, SettingsSecondaryButton,
} from './components/settings-ui';

/** 结合本地分享状态和远端连接状态提示下一步，优先说明私密、身份变更和停止待确认等限制。 */
function details(s: SyncStatus) {
  if (s.state === 'private') return '此会话已锁定为星环私密，无法同步或使用星环模型。独立配置仍遵循原设置。';
  if (s.state === 'another') return '已选择另一段会话。请从历史会话切回原会话，停止同步后再选择。';
  if (s.link === 'different') return '配对身份已更换。旧队列不会上传。请解除本机关联，再到星环处理原副本。';
  if (s.state === 'closing') return '本机已停止提交，等待星环确认关闭。恢复连接后继续核对。';
  if (s.state === 'conflict') return '同步中断，存在 1 项冲突。请检查网页副本后重试或停止同步。';
  if (s.link === 'denied') return '请在星环设备管理中单独允许会话同步。重新授权后需重新选择。';
  if (s.link === 'offline') return '设备离线。已选择的会话可继续写公开留言，重连后先核对权限。';
  if (s.link === 'checking') return '正在核对同步权限…';
  if (s.link === 'error') return '同步未确认，正在重试。请检查星环服务和本机数据库。';
  if (s.state === 'active') return '星环模型的公开问答和跨端留言将同步。独立聊天、附件和人设只留在本机。';
  return '仅同步所选会话的星环公开问答与跨端留言。旧版未标记记录、独立聊天、附件和人设不参与。';
}

const labels = {
  local: '仅本机', active: '已选择', closing: '停止待确认', closed: '已停止',
  conflict: '存在冲突', private: '星环私密', another: '其他会话',
};

export function SessionSyncPanel() {
  const { status: s, error } = useSessionSync(true);
  const [preview, setPreview] = useState<{ action: SyncAction; sessionId: string; count: number }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  if (error) return <SettingsErrorBanner message="无法读取会话，请检查本机数据库，正在重试。" />;
  if (!s) return <SettingsLoading />;
  const selected = ['active', 'closing', 'conflict'].includes(s.state);
  const canStart = ['local', 'closed'].includes(s.state) && s.link === 'online';
  // 固定用户预览时的会话编号和消息条数，提交时由主进程再次核对。
  const choose = (action: SyncAction) => {
    setFailed(false);
    setPreview({ action, sessionId: s.sessionId, count: s.preview });
  };
  /** 同一时间只提交一次操作，失败后关闭旧预览，等待用户重新核对。 */
  async function commit(action: SyncAction, id: string, count: number) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      await window.shorekeeper.orbit.syncAction(action, id, count);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setPreview(undefined);
      setBusy(false);
      writing.current = false;
    }
  }

  return (
    <SettingsPanel title="会话接续" subtitle={'当前会话 · ' + s.sessionId.slice(-8)}
      badge={<SettingsBadge tone={s.state === 'active' && s.link === 'online' ? 'green' : 'muted'}>
        {labels[s.state]}
      </SettingsBadge>}>
      <p role="status" className="text-xs leading-relaxed text-keeper-ice/80">{details(s)}</p>
      {s.suffix && s.state !== 'private' && (
        <p className="break-words text-xs leading-relaxed text-keeper-ice/65">
          分享尾号 {s.suffix} · 已接续 {s.cursor} 条 · 待发 {s.pending} 条<br />
          最近同步 {s.lastSuccess ? new Date(s.lastSuccess).toLocaleString() : '尚未完成'}
        </p>
      )}
      {failed && <SettingsErrorBanner message="操作未确认，请重新核对会话、权限和消息数量。" />}
      {preview && preview.sessionId === s.sessionId ? (
        <div className="space-y-3 rounded-xl border border-keeper-cyan/20 bg-keeper-cyan/5 p-3">
          <p className="text-xs leading-relaxed text-keeper-ice">
            {preview.action === 'start'
              ? '待同步公开文字 ' + preview.count + ' 条。确认后，星环管理员可读写此副本，之后的公开文字也会同步。'
              : preview.action === 'private'
                ? '永久关闭此会话的星环同步和星环模型。已存在的网页副本需在星环单独删除。'
                : '停止发送并保留本机记录。未送达的文字不再上传，已提交的网页副本可在星环单独删除。'}
          </p>
          <SettingsInlineActions>
            <SettingsPrimaryButton disabled={busy || s.busy} className="px-3"
              onClick={() => void commit(preview.action, preview.sessionId, preview.count)}>
              {preview.action === 'start' ? '确认同步' : preview.action === 'stop' ? '确认停止' : '确认设为私密'}
            </SettingsPrimaryButton>
            <SettingsSecondaryButton onClick={() => setPreview(undefined)}>取消</SettingsSecondaryButton>
          </SettingsInlineActions>
        </div>
      ) : (
        <SettingsInlineActions>
          {canStart && <SettingsPrimaryButton disabled={busy || s.busy} className="px-3"
            onClick={() => choose('start')}>选择当前会话</SettingsPrimaryButton>}
          {selected && (s.state !== 'closing' || s.link === 'different') && (
            <SettingsActionLink danger disabled={busy || s.busy} onClick={() => choose('stop')}>
              {s.link === 'different' ? '解除本机关联' : '停止同步'}
            </SettingsActionLink>
          )}
          {s.state === 'local' || s.state === 'closed' ? (
            <SettingsActionLink disabled={busy || s.busy} onClick={() => choose('private')}>设为星环私密</SettingsActionLink>
          ) : null}
          {(s.link === 'error' || s.state === 'conflict' || s.state === 'closing') && (
            <SettingsActionLink disabled={busy || s.busy}
              onClick={() => void commit('retry', s.sessionId, 0)}>重新核对</SettingsActionLink>
          )}
        </SettingsInlineActions>
      )}
    </SettingsPanel>
  );
}
