import { useEffect, useState } from 'react';
import type { SyncStatus } from '@/shared/orbit';

export function useSessionSync(enabled: boolean, sessionId?: string | null) {
  const [value, setValue] = useState<SyncStatus>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const api = window.shorekeeper?.orbit;
    if (!enabled || !api?.syncStatus) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await api.syncStatus();
        if (!disposed) {
          setValue(next);
          setError(false);
        }
      } catch {
        if (!disposed) setError(true);
      }
      if (!disposed) timer = setTimeout(read, 1200);
    }
    void read();
    return () => { disposed = true; clearTimeout(timer); };
  }, [enabled, sessionId]);
  const matches = !sessionId || value?.sessionId === sessionId;
  return { status: enabled && matches && !error ? value : undefined, error };
}
