import { request } from 'node:http';

export interface OrbitPresence {
  status: 'pending' | 'offline' | 'online';
  sequence: number;
  onlineUntil: number | null;
}

export class OrbitHttpError extends Error {
  constructor(readonly status: number, readonly cancelled = false) {
    super('星环设备服务请求失败');
  }
}

function parsePresence(value: unknown): OrbitPresence {
  if (!value || typeof value !== 'object') throw new OrbitHttpError(400);
  const { status, sequence, onlineUntil } = value as Record<string, unknown>;
  if ((status !== 'pending' && status !== 'offline' && status !== 'online')
      || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0
      || (status === 'pending' && sequence !== 0)) throw new OrbitHttpError(400);

  if (status !== 'online') {
    if (onlineUntil !== null) throw new OrbitHttpError(400);
    return { status, sequence, onlineUntil: null };
  }
  const until = typeof onlineUntil === 'string' ? Date.parse(onlineUntil) : NaN;
  // Windows can quantize the JVM and Electron clocks on different ticks. Tolerate one tick of
  // timestamp skew, but never report a lease longer than 15 seconds from receipt.
  const latest = Date.now() + 15_000;
  if (!Number.isFinite(until) || until > latest + 16 || sequence === 0) {
    throw new OrbitHttpError(400);
  }
  return { status, sequence, onlineUntil: Math.min(until, latest) };
}

// Use a direct loopback connection. Never forward the device bearer via a redirect or proxy.
export function requestOrbit(
  path: string,
  key: string,
  signal: AbortSignal,
  body?: Record<string, string | number>,
): Promise<OrbitPresence> {
  return orbitJson('/devices' + path, key, signal, body).then(parsePresence);
}

export function orbitJson(
  path: string, key: string, signal: AbortSignal, body?: Record<string, unknown>,
  timeout = 3000, maxLength = 2048,
  monitor?: { deviceId: string; grantId?: string },
): Promise<Record<string, unknown>> {
  const port = process.env.ORBIT_DEVICES_PORT ?? '8081';
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new OrbitHttpError(400);
  }
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: Number(port), path: '/api/v1' + path,
      method: body ? 'POST' : 'GET', agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      headers: {
        Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
        ...(monitor && { 'X-Orbit-Device': monitor.deviceId }),
        ...(monitor?.grantId && { 'X-Orbit-Grant': monitor.grantId }),
      },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200 && status !== 409) {
        res.destroy();
        reject(new OrbitHttpError(status));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (chunk: string) => {
        data += chunk;
        if (data.length > maxLength) res.destroy(new OrbitHttpError(400));
      });
      res.on('end', () => {
        try {
          const value = JSON.parse(data);
          if (status !== 200) return reject(new OrbitHttpError(status, value?.code === 'CANCELLED'));
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
          resolve(value);
        } catch {
          reject(new OrbitHttpError(status === 200 ? 400 : status));
        }
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
