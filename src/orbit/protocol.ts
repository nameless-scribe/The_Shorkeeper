import { request as http } from 'node:http';
import { request as https } from 'node:https';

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

export function localOrigin(): string {
  const port = process.env.ORBIT_DEVICES_PORT ?? '8081';
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new OrbitHttpError(400);
  }
  return new URL('http://127.0.0.1:' + port).origin;
}

/** Accept a copied web entry point, never a path prefix, credentials, or a query string. */
export function cloudOrigin(input: string): string {
  const raw = input.trim();
  const match = /^https:\/\/([a-z0-9.[\]:-]+)(?:\/(?:index\.html)?)?(?:#\/[a-z0-9/_-]*)?$/i.exec(raw);
  if (raw.length > 320 || !match) throw new OrbitHttpError(400);
  const url = new URL(raw);
  const authority = match[1].toLowerCase();
  if ((authority !== url.host && authority !== url.hostname + ':443') || url.port === '0'
      || url.hostname.startsWith('.') || url.hostname.endsWith('.') || url.hostname.includes('..')) {
    throw new OrbitHttpError(400);
  }
  return url.origin;
}

export async function checkCloud(origin: string, signal: AbortSignal): Promise<string> {
  const probe = await orbitJson('/health', { origin: cloudOrigin(origin), key: '' }, signal, undefined, 8000);
  if (probe.status !== 'UP' || typeof probe.version !== 'string'
      || !/^[0-9][0-9A-Za-z.+-]{0,47}$/.test(probe.version)) throw new OrbitHttpError(400);
  return probe.version;
}

function parsePresence(value: unknown, serverDate?: number): OrbitPresence {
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
  const now = Date.now();
  const latest = now + 15_000;
  // HTTPS Date has one-second precision. Round the remaining lease down on different clocks.
  const remote = serverDate !== undefined && Number.isFinite(serverDate);
  const expires = remote ? now + (until - serverDate - 1000) : until;
  if (!Number.isFinite(expires) || expires > latest + 16 || sequence === 0) {
    throw new OrbitHttpError(400);
  }
  return { status, sequence, onlineUntil: Math.min(expires, latest) };
}

// Each request stays on the verified pairing origin. Never follow redirects.
export function requestOrbit(
  path: string,
  key: string,
  signal: AbortSignal,
  body?: Record<string, string | number>,
  origin = localOrigin(),
): Promise<OrbitPresence> {
  let serverDate: number | undefined;
  return orbitJson('/devices' + path, { key, origin }, signal, body, 5000, 2048, undefined,
    date => { serverDate = date; }).then(value => parsePresence(value, serverDate));
}

export function orbitJson(
  path: string, access: { key: string; origin?: string }, signal: AbortSignal, body?: Record<string, unknown>,
  timeout = 3000, maxLength = 2048,
  monitor?: { deviceId: string; grantId?: string },
  clock?: (date: number) => void,
): Promise<Record<string, unknown>> {
  const { origin = localOrigin(), key } = access;
  const secure = origin.startsWith('https://');
  if ((secure ? cloudOrigin(origin) : localOrigin()) !== origin) throw new OrbitHttpError(400);
  const endpoint = new URL(origin);
  const request = secure ? https : http;
  return new Promise((resolve, reject) => {
    const req = request(endpoint, {
      path: '/api/v1' + path, rejectUnauthorized: true,
      method: body ? 'POST' : 'GET', agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      headers: {
        ...(key && { Authorization: 'Bearer ' + key }), 'Content-Type': 'application/json',
        ...(monitor && { 'X-Orbit-Device': monitor.deviceId }),
        ...(monitor?.grantId && { 'X-Orbit-Grant': monitor.grantId }),
      },
    }, (res) => {
      if (secure && clock && res.headers.date) clock(Date.parse(res.headers.date));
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
