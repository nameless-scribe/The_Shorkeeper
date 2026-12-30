import { useEffect, useState } from 'react';
import { isOrbitPairingId, type OrbitCheck } from '../../shared/orbit';
import { SettingsSegmented } from './components/SettingsSegmented';
import {
  SETTINGS_INPUT_CLASS, SettingsField, SettingsPrimaryButton,
} from './components/settings-ui';

interface Props {
  busy: boolean;
  onPair: (id: string, origin?: string) => void;
}

/** 云端配对前先匿名检查站点。更换连接方式或网址后清空原编号和检查结果。 */
export function OrbitPairForm({ busy, onPair }: Props) {
  const [target, setTarget] = useState<'local' | 'cloud'>('local');
  const [input, setInput] = useState('');
  const [id, setId] = useState('');
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<OrbitCheck>();
  const cloud = target === 'cloud';
  const ready = !cloud || check?.ok;
  const valid = isOrbitPairingId(id.trim());

  useEffect(() => {
    if (!check?.ok) return;
    // 比主进程的五分钟有效期提前五秒收起配对入口，给提交操作留出时间。
    const timer = setTimeout(() => setCheck(undefined), 295_000);
    return () => clearTimeout(timer);
  }, [check]);

  async function verify() {
    setCheck(undefined);
    setChecking(true);
    try {
      setCheck(await window.shorekeeper.orbit.check(input.trim()));
    } catch {
      setCheck({ ok: false, reason: 'unreachable' });
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <SettingsSegmented value={target} options={[
        { value: 'local', label: '本机星环' }, { value: 'cloud', label: '云端星环' },
      ]} onChange={next => {
        if (checking || busy || next === target) return;
        setTarget(next);
        setId('');
        setCheck(undefined);
      }} />
      {cloud && (
        <>
          <SettingsField label="星环网址" hint="粘贴星环网页地址，仅通过 HTTPS 检查服务版本。请勿填写管理令牌。">
            <input className={SETTINGS_INPUT_CLASS} value={input} disabled={checking || busy}
              onChange={e => { setInput(e.target.value); setCheck(undefined); setId(''); }}
              placeholder="https://orbit.example.com" autoComplete="off" spellCheck={false} maxLength={320} />
          </SettingsField>
          <SettingsPrimaryButton className="w-full" disabled={checking || busy || !input.trim()} onClick={() => void verify()}>
            {checking ? '正在检查…' : '检查连接'}
          </SettingsPrimaryButton>
          {check && (check.ok ? (
            <p role="status" className="break-all text-xs leading-relaxed text-keeper-cyan">
              检查通过 · {check.version}<br />配对前请核对站点 {check.origin}
            </p>
          ) : (
            <p role="alert" className="text-xs leading-relaxed text-keeper-ice/80">
              {check.reason === 'address'
                ? '请输入完整的 HTTPS 站点地址，去掉账号、参数和子目录。'
                : '检查失败。请核对网址、网络、证书和星环服务，确保地址无需跳转。'}
            </p>
          ))}
        </>
      )}
      {ready && (
        <>
          <SettingsField label="一次性配对编号" hint={id && !valid ? '请粘贴完整的 36 位编号，包含连字符。' : '编号在创建后 5 分钟内有效。'}>
            <input className={SETTINGS_INPUT_CLASS} value={id} onChange={e => setId(e.target.value)}
              autoComplete="off" spellCheck={false} maxLength={40} placeholder="粘贴星环生成的编号" />
          </SettingsField>
          <SettingsPrimaryButton className="w-full" disabled={busy || !valid}
            onClick={() => onPair(id.trim(), cloud && check?.ok ? check.origin : undefined)}>开始配对</SettingsPrimaryButton>
        </>
      )}
    </>
  );
}
