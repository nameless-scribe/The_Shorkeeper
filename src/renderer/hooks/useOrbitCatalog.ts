import { useEffect, useState } from 'react';
import type { OrbitCatalog } from '@/shared/orbit';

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

  // Keep a managed selection pinned even when credentials expire. Only user action restores a private profile.
  const available = catalog.state === 'ready' && catalog.remaining > 0 && catalog.models.includes(model);
  return { catalog, model, setModel, available };
}
