import { trustedIpcMain as ipcMain } from './trusted-ipc';
import { parseAgentSendPayload } from '../../src/shared/ipc-validation';
import { requireFiniteNumber, requireRecord, requireString } from '../../src/shared/ipc-validation';
import { ev } from '../../src/agent/events';
import {
  acquireSessionRun,
  abortAllSessionRuns,
  releaseSessionRun,
  setSessionRunId,
} from '../../src/agent/session-run-lock';
import { resolveAgentSession } from '../../src/agent/resolve-session';
import { cancelAllPendingPermissions } from './permission';
import { cancelAllPendingQuestions } from './ask';
import { formatAttachmentsForMessage } from '../../src/workspace/import';
import { enrichAttachmentsMessage } from '../../src/workspace/attachment-preparse';
import { orbitModels } from './orbit';
import { isLocalOnly, savePublicText } from '../../src/db/repositories/orbit-sync';
import { runOrchestrator } from '../../src/agent/orchestrator';
import { getRunCheckpointInfo } from '../../src/db/repositories/run-checkpoints';
import { listErpRunReports } from '../../src/db/repositories/erp-work-reports';
import {
  getRunDiagnostic,
  listRunDiagnostics,
} from '../../src/agent/run-observability';
import {
  getTaskRun,
  listApprovals,
  listRunArtifacts,
  listTaskRunSteps,
  listTaskRuns,
} from '../../src/db/repositories/task-runs';
import type { TaskRunDetail, TaskRunInfo } from '../../src/shared/types';
import { listTaskRunContextSources } from '../../src/db/repositories/context-sources';
import { resolveContextSourceRef } from '../../src/agent/context-sources';
import {
  broadcastAgentEvent,
  onRunError,
  onRunFinished,
  onRunStarted,
} from '../state/presence';

export function registerAgentIpc() {
  ipcMain.handle('agent:send', async (event, rawPayload: unknown) => {
    const payload = parseAgentSendPayload(rawPayload);
    const session = resolveAgentSession(payload.sessionId);
    if (!session) {
      return { ok: false, error: '会话不存在' };
    }

    const resolvedSessionId = session.id;
    // 以主进程解析出的会话为准，避免界面状态过期时将已设为私密的对话发给星环。
    if (payload.orbitModel && isLocalOnly(resolvedSessionId)) {
      return { ok: false, error: '星环已禁用此私密会话的托管调用' };
    }
    const controller = acquireSessionRun(resolvedSessionId);
    if (!controller) {
      return { ok: false, error: '上一条消息仍在处理中' };
    }

    onRunStarted();
    const abortOnSenderDestroyed = () => controller.abort();
    event.sender.once('destroyed', abortOnSenderDestroyed);

    let runId: string | null = null;
    let terminalError: string | null = null;
    let presenceSettled = false;

    try {
      // 星环只接收本次输入的文字，跳过独立模式下的附件读取和内容补充。
      const userMessage = payload.orbitModel ? payload.message : await enrichAttachmentsMessage(
        formatAttachmentsForMessage(payload.message, payload.attachments ?? []),
        payload.attachments ?? [],
      );

      for await (const agEvent of runOrchestrator(
        userMessage,
        resolvedSessionId,
        controller.signal,
        {
          resumeCheckpointId: payload.resumeCheckpointId, userIntentText: payload.message,
          ...(payload.orbitModel ? {
            orbit: { model: payload.orbitModel, complete: orbitModels.complete.bind(orbitModels), save: savePublicText },
          } : {}),
        },
      )) {
        if (controller.signal.aborted) break;

        if (agEvent.type === 'run_started') {
          runId = agEvent.runId;
          setSessionRunId(resolvedSessionId, agEvent.runId);
        }

        if (agEvent.type === 'run_finished') {
          onRunFinished();
          presenceSettled = true;
        } else if (agEvent.type === 'run_error') {
          onRunError();
          presenceSettled = true;
          terminalError = agEvent.message;
        }

        broadcastAgentEvent(agEvent);
      }

      if (terminalError) {
        return { ok: false, error: terminalError, runId };
      }
      return { ok: true, runId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!presenceSettled) {
        onRunError();
        presenceSettled = true;
      }
      broadcastAgentEvent(
        ev.runError(runId ?? 'unknown', message, resolvedSessionId),
      );
      return { ok: false, error: message, runId };
    } finally {
      event.sender.removeListener('destroyed', abortOnSenderDestroyed);
      if (!presenceSettled) onRunError();
      releaseSessionRun(resolvedSessionId, controller);
    }
  });

  ipcMain.handle('agent:abort', () => {
    cancelAllPendingPermissions();
    cancelAllPendingQuestions();
    const cancelled = abortAllSessionRuns();
    for (const { sessionId, runId } of cancelled) {
      broadcastAgentEvent(
        ev.runError(runId ?? 'unknown', '已取消', sessionId),
      );
    }
    return { ok: true };
  });

  ipcMain.handle(
    'agent:diagnostics',
    (_event, query?: { runId?: unknown; limit?: unknown }) => {
      if (query === undefined) return listRunDiagnostics();
      const input = requireRecord(query, '运行诊断参数');
      if (input.runId !== undefined) {
        return getRunDiagnostic(requireString(input.runId, 'runId', { maxLength: 200 }).trim());
      }
      const limit = input.limit === undefined
        ? undefined
        : Math.floor(requireFiniteNumber(input.limit, 'limit', { min: 1, max: 100 }));
      return listRunDiagnostics(limit);
    },
  );

  // 持久化的运行记录：与内存诊断不同，应用重启后仍可解释每次 run 的状态和产物。
  ipcMain.handle(
    'agent:runHistory',
    (_event, query?: { sessionId?: unknown; limit?: unknown }): TaskRunInfo[] => {
      if (query === undefined) return listTaskRuns();
      const input = requireRecord(query, '运行记录参数');
      const sessionId = input.sessionId === undefined
        ? undefined
        : requireString(input.sessionId, 'sessionId', { maxLength: 200 }).trim();
      const limit = input.limit === undefined
        ? undefined
        : Math.floor(requireFiniteNumber(input.limit, 'limit', { min: 1, max: 500 }));
      return listTaskRuns({ sessionId, limit });
    },
  );

  ipcMain.handle('agent:runDetail', (_event, rawRunId: unknown): TaskRunDetail | null => {
    const runId = requireString(rawRunId, 'runId', { maxLength: 200 }).trim();
    const run = getTaskRun(runId);
    if (!run) return null;
    return {
      run,
      steps: listTaskRunSteps(runId),
      artifacts: listRunArtifacts(runId),
      approvals: listApprovals({ runId }),
      contextSources: listTaskRunContextSources(runId),
      erpReports: listErpRunReports(runId),
      checkpoint: getRunCheckpointInfo(runId),
    };
  });

  ipcMain.handle('agent:sourceDetail', (_event, rawSourceRef: unknown) => {
    const sourceRef = requireString(rawSourceRef, 'sourceRef', { maxLength: 240 }).trim();
    return resolveContextSourceRef(sourceRef);
  });
}

export { isSessionRunActive } from '../../src/agent/session-run-lock';
