import { safeStorage } from 'electron';
import { orbitIdentityStore } from '../../src/config/orbit';
import { OrbitModels } from '../../src/orbit/models';
import { OrbitConnection } from '../../src/orbit/connection';
import { OrbitSync } from '../../src/orbit/sync';
import { OrbitWatch, watchAction } from '../../src/orbit/watch';
import { isOrbitPairingId } from '../../src/shared/orbit';
import { requireRecord, requireString } from '../../src/shared/ipc-validation';
import { trustedIpcMain as ipcMain } from './trusted-ipc';

// 模型、同步和监控共用同一个配对实例。心跳成功时推进同步，清除身份时丢弃报价提案。
export const orbitConnection: OrbitConnection = new OrbitConnection(
  undefined, () => sync.kick(), () => watch.clear(),
);
const sync = new OrbitSync(orbitConnection);
const watch = new OrbitWatch(orbitConnection);
export const orbitModels = new OrbitModels(orbitConnection);

/** 恢复本地配对并注册受信的星环 IPC。先校验渲染进程传来的数据，再交给各业务模块处理。 */
export function registerOrbitIpc(): void {
  // Linux 退回明文存储或无法识别后端时，禁止把配对凭据写入设置。
  const requireKeyring = () => {
    if (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())) {
      throw new Error('系统密钥环不可用');
    }
  };
  orbitConnection.restore({
    ...orbitIdentityStore,
    save(identity) {
      requireKeyring();
      orbitIdentityStore.save(identity);
    },
  });
  ipcMain.handle('orbit:get', () => orbitConnection.snapshot());
  ipcMain.handle('orbit:check', (_event, input: unknown) =>
    orbitConnection.check(requireString(input, '星环地址', { maxLength: 320 })));
  ipcMain.handle('orbit:remember', () => orbitConnection.remember());
  ipcMain.handle('orbit:models', () => orbitModels.catalog());
  ipcMain.handle('orbit:watch', (_event, raw: unknown) => watch.run(watchAction(raw)));
  ipcMain.handle('orbit:syncStatus', () => sync.status());
  ipcMain.handle('orbit:syncAction', (_event, raw: unknown) => {
    const { action, sessionId, count } = requireRecord(raw);
    if (!isOrbitPairingId(sessionId) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
        || (action !== 'start' && action !== 'stop' && action !== 'private' && action !== 'retry')) {
      throw new TypeError('无效的同步操作');
    }
    return sync.act(action, sessionId, count);
  });
  ipcMain.handle('orbit:note', (_event, id: unknown, value: unknown) => {
    if (!isOrbitPairingId(id)) throw new TypeError('无效的会话编号');
    sync.note(id, requireString(value, '公开留言', { maxLength: 2000 }).trim());
  });
  ipcMain.handle('orbit:cancel', (_event, runId: unknown) => {
    if (!isOrbitPairingId(runId)) throw new TypeError('无效的星环运行编号');
    return orbitModels.cancel(runId);
  });
  ipcMain.handle('orbit:pair', (_event, id: unknown, origin: unknown) => {
    if (!isOrbitPairingId(id)) throw new TypeError('无效的星环配对编号');
    return orbitConnection.pair(id.toLowerCase(),
      origin === undefined ? undefined : requireString(origin, '星环地址', { maxLength: 320 }));
  });
  ipcMain.handle('orbit:pause', () => orbitConnection.pause());
  ipcMain.handle('orbit:resume', () => orbitConnection.resume());
  ipcMain.handle('orbit:forget', () => orbitConnection.forget());
}
