import { useEffect, useState } from 'react';
import type { OrbitCatalog } from '@/shared/orbit';

/** 轮询星环模型目录和剩余额度。设置或会话刷新时重新读取，旧轮询的迟到结果不再更新界面。 */
export function useOrbitCatalog(refreshKey: number, settingsOpen: boolean) {
  const [catalog, setCatalog] = useState<OrbitCatalog>({ state: 'off' });
  const [model, setModel] = useState('');
  useEffect(() => {
    const api = window.shorekeeper?.orbit;
    if (!api?.models) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let loading: ReturnType<typeof setTimeout>;
    async function read() {
      loading = setTimeout(() => {
        if (!disposed) setCatalog({ state: 'loading' });
      }, 600);
      const next = await api.models().catch(() => ({ state: 'error' } as const));
      clearTimeout(loading);
      if (disposed) return;
      setCatalog((previous) => previous.state === next.state && next.state !== 'ready' ? previous : next);
      timer = setTimeout(read, 3000);
    }
    void read();
    return () => { disposed = true; clearTimeout(timer); clearTimeout(loading); };
  }, [refreshKey, settingsOpen]);

  // 即使授权过期也保留用户选择的托管模型，暂停发送，等待用户主动切换到独立配置。
  const available = catalog.state === 'ready' && catalog.remaining > 0 && catalog.models.includes(model);
  return { catalog, model, setModel, available };
}
