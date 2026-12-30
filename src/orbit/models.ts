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

/** 托管推理只使用本次配对的星环服务。按运行编号保留发起时的身份，取消时沿用原站点。 */
export class OrbitModels {
  private readonly pending = new Map<string, Access>();

  constructor(private readonly connection: OrbitConnection) {}

  /** 仅接收零外部预算且额度、模型列表均有效的目录，区分未连接、离线和权限被拒。 */
  async catalog(): Promise<OrbitCatalog> {
    const access = this.connection.modelAccess();
    if (!access) return { state: this.connection.snapshot().confirmed ? 'offline' : 'off' };
    try {
      const result = await orbitJson('/models?deviceId=' + access.deviceId + '&agent=shorekeeper&mode=managed',
        access, access.signal, undefined, 3000, 8192);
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

  /** 只取消本进程仍在等待的运行，收到对应编号的取消回执才返回成功。 */
  async cancel(runId: string): Promise<boolean> {
    const access = this.pending.get(runId);
    if (!access) return false;
    try {
      const reply = await orbitJson('/model-runs/' + runId + '/cancel?deviceId=' + access.deviceId,
        access, AbortSignal.timeout(3000), {});
      return reply.requestId === runId && reply.status === 'cancelled';
    } catch {
      // 本地中止等待无法证明网关已取消，缺少回执时仍需提示结果未确认。
      return false;
    }
  }

  /** 仅提交当前一条公开文字。用户停止或网关确认取消时返回 null，其他异常由调用方展示。 */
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
      const result = await orbitJson('/model-runs', access, signal, {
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
        if (error.status === 502 || error.status === 504) throw new Error('星环模型未能正常回复，请检查兼容服务');
      }
      if (!signal.aborted) {
        // 回执丢失时额度可能已被占用。只回查原运行，避免重复推理或自动切换到私人配置。
        const state = await orbitJson('/model-runs/' + runId + '?deviceId=' + access.deviceId,
          access, signal).catch(() => null);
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
