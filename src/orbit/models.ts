import { isOrbitModel, isOrbitPairingId, type OrbitCatalog } from '../shared/orbit';
import type { OrbitConnection } from './connection';
import { orbitJson, OrbitHttpError } from './protocol';

type Access = NonNullable<ReturnType<OrbitConnection['modelAccess']>>;
export interface OrbitAnswer {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export class OrbitModels {
  private readonly pending = new Map<string, Access>();

  constructor(private readonly connection: OrbitConnection) {}

  async catalog(): Promise<OrbitCatalog> {
    const access = this.connection.modelAccess();
    if (!access) return { state: this.connection.snapshot().confirmed ? 'offline' : 'off' };
    try {
      const result = await orbitJson('/models?deviceId=' + access.deviceId + '&agent=shorekeeper&mode=managed',
        access.key, access.signal, undefined, 3000, 8192);
      const { models, dailyLimit, remaining, maxTokens } = result;
      if (access.signal.aborted || result.externalBudgetCny !== 0 || !Array.isArray(models)
          || models.length > 32 || !models.every(isOrbitModel) || new Set(models).size !== models.length
          || !count(remaining) || !count(dailyLimit) || remaining > dailyLimit || !count(maxTokens) || maxTokens < 1) {
        return { state: 'error' };
      }
      return { state: 'ready', models, dailyLimit, remaining, maxTokens };
    } catch (error) {
      return { state: error instanceof OrbitHttpError && error.status === 403 ? 'denied' : 'error' };
    }
  }

  async cancel(runId: string): Promise<boolean> {
    const access = this.pending.get(runId);
    if (!access) return false;
    try {
      const reply = await orbitJson('/model-runs/' + runId + '/cancel?deviceId=' + access.deviceId,
        access.key, AbortSignal.timeout(3000), {});
      return reply.requestId === runId && reply.status === 'cancelled';
    } catch {
      // No acknowledgement. Never substitute a local abort for confirmation from the gateway.
      return false;
    }
  }

  async complete(runId: string, model: string, message: string, outer?: AbortSignal): Promise<OrbitAnswer | null> {
    const access = this.connection.modelAccess();
    if (!access || !isOrbitPairingId(runId) || !isOrbitModel(model) || this.pending.has(runId)) {
      throw new Error('星环不可用，请检查设备连接和模型授权');
    }
    const signal = outer ? AbortSignal.any([outer, access.signal]) : access.signal;
    if (signal.aborted) return null;
    this.pending.set(runId, access);
    const cancel = () => { void this.cancel(runId); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await orbitJson('/model-runs', access.key, signal, {
        requestId: runId, deviceId: access.deviceId, agent: 'shorekeeper', mode: 'managed',
        privacy: 'public', model, message,
      }, 36_000, 128 * 1024);
      const { text, promptTokens, completionTokens } = result;
      if (signal.aborted || result.requestId !== runId || result.model !== model || result.estimatedCostCny !== 0
          || typeof text !== 'string' || !text.trim() || text.length > 16384
          || !(promptTokens === null || count(promptTokens)) || !(completionTokens === null || count(completionTokens))) {
        throw new OrbitHttpError(400);
      }
      return { text, promptTokens, completionTokens };
    } catch (error) {
      if (outer?.aborted || (error instanceof OrbitHttpError && error.cancelled)) return null;
      if (error instanceof OrbitHttpError) {
        if (error.status === 403) throw new Error('星环模型权限不可用，请核对设备和模型授权');
        if (error.status === 409) throw new Error('星环已有任务或请求编号重复，未重复执行');
        if (error.status === 429) throw new Error('星环今日额度已用完');
        if (error.status === 502 || error.status === 504) throw new Error('星环本机模型未能正常回复，请检查兼容服务');
      }
      if (!signal.aborted) {
        // A lost response may already have consumed the reservation. Only query the original run.
        const state = await orbitJson('/model-runs/' + runId + '?deviceId=' + access.deviceId,
          access.key, signal).catch(() => null);
        if (state?.requestId === runId) {
          if (state.status === 'cancelled') return null;
          if (state.status === 'succeeded') throw new Error('星环推理已完成，但回复未送达，未重复提交');
          if (state.status === 'failed') throw new Error('星环推理失败，请检查本机模型服务');
        }
      }
      throw new Error('星环请求结果未确认，未自动重试或切换配置');
    } finally {
      signal.removeEventListener('abort', cancel);
      this.pending.delete(runId);
    }
  }
}
