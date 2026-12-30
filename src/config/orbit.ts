import { deleteSetting, getSetting, setSetting } from '../db/app-settings';
import { cloudOrigin } from '../orbit/protocol';
import { isProtectedSecret, protectSecretStrict, revealSecret } from '../security/secret-storage';
import { isOrbitPairingId } from '../shared/orbit';

export interface OrbitIdentity {
  origin: string;
  id: string;
  key: string;
  bindingId: string;
}

const setting = 'orbit.cloud.pairing.v1';

/** 将站点、设备身份、凭据和本地绑定一起交给系统加密保存，避免恢复时跨站点混用。 */
export const orbitIdentityStore = {
  /** 从未保存时返回 null。明文、解密失败或字段不完整都视为异常，交给上层提示用户处理。 */
  load(): OrbitIdentity | null {
    const value = getSetting(setting);
    if (value === null) return null;
    if (!isProtectedSecret(value)) throw new Error('配对记录未加密');
    const { origin, id, key, bindingId } = JSON.parse(revealSecret(value));
    if (typeof origin !== 'string' || cloudOrigin(origin) !== origin || !isOrbitPairingId(id)
        || !isOrbitPairingId(bindingId) || typeof key !== 'string' || !/^dev_[0-9a-f]{64}$/.test(key)) {
      throw new Error('无效的星环配对记录');
    }
    return { origin, id, key, bindingId };
  },
  save({ origin, id, key, bindingId }: OrbitIdentity): void {
    setSetting(setting, protectSecretStrict(JSON.stringify({ origin, id, key, bindingId })));
  },
  remove(): void {
    deleteSetting(setting);
  },
};
