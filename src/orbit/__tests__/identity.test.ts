import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { orbitIdentityStore } from '../../config/orbit';
import { deleteSetting, getSetting, setSetting } from '../../db/app-settings';
import { protectSecretStrict, revealSecret } from '../../security/secret-storage';

vi.mock('../../db/app-settings', () => ({
  deleteSetting: vi.fn(), getSetting: vi.fn(), setSetting: vi.fn(),
}));
vi.mock('../../security/secret-storage', () => ({
  isProtectedSecret: (value: string) => value.startsWith('safe-storage:v1:'),
  protectSecretStrict: vi.fn(), revealSecret: vi.fn(),
}));

const saved = 'safe-storage:v1:opaque';
const record = {
  id: randomUUID(), key: 'dev_' + 'a'.repeat(64), origin: 'https://orbit.example', bindingId: randomUUID(),
};
beforeEach(() => { vi.resetAllMocks(); });

it('stores the whole binding under one encrypted setting and deletes it on forget', () => {
  vi.mocked(protectSecretStrict).mockReturnValue(saved);
  orbitIdentityStore.save(record);
  expect(JSON.parse(vi.mocked(protectSecretStrict).mock.calls[0][0])).toEqual(record);
  expect(setSetting).toHaveBeenCalledWith('orbit.cloud.pairing.v1', saved);
  vi.mocked(getSetting).mockReturnValue(saved);
  vi.mocked(revealSecret).mockReturnValue(JSON.stringify(record));
  expect(orbitIdentityStore.load()).toEqual(record);
  orbitIdentityStore.remove();
  expect(deleteSetting).toHaveBeenCalledWith('orbit.cloud.pairing.v1');
});

it('never saves plaintext or loads an unprotected, partial or redirected binding', () => {
  vi.mocked(protectSecretStrict).mockImplementation(() => { throw new Error('unavailable'); });
  expect(() => orbitIdentityStore.save(record)).toThrow();
  expect(setSetting).not.toHaveBeenCalled();
  vi.mocked(getSetting).mockReturnValue(JSON.stringify(record));
  expect(() => orbitIdentityStore.load()).toThrow();
  expect(revealSecret).not.toHaveBeenCalled();
  vi.mocked(getSetting).mockReturnValue(saved);
  for (const patch of [{ key: 'bad' }, { origin: 'http://127.0.0.1' }, { origin: 'https://x/#/home' },
    { id: 'invalid' }, { bindingId: undefined }]) {
    vi.mocked(revealSecret).mockReturnValue(JSON.stringify({ ...record, ...patch }));
    expect(() => orbitIdentityStore.load()).toThrow();
  }
});
