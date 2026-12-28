import type { PermissionPolicy } from '../agent/types';
import { resolveToolPermission } from '../agent/permissions';
import type { ToolContext, ToolDefinition, ToolResult } from '../tools/types';
import { WORKSPACE_WRITE_CONTRACT } from '../tools/contract';
import { buildFileArtifact, withFileArtifact } from '../tools/file/artifact';
import { enforceToolEvidence } from '../tools/evidence';
import { createToolError } from '../tools/result';
import { archiveConversationToKnowledge, buildArchiveConfirmation, type KnowledgeArchiveScope } from './conversation-knowledge';

/** The existing archive shortcut uses the same tool, permission and evidence contracts as the agent. */
export const conversationArchiveTool: ToolDefinition = {
  name: 'archive_conversation_to_knowledge',
  description: '将当前会话提炼并归档到知识库',
  category: 'memory',
  requiresPermission: ['filesystem:write'],
  sideEffects: { ...WORKSPACE_WRITE_CONTRACT, idempotent: false },
  parameters: { type: 'object', properties: { scope: { type: 'string', enum: ['session', 'turn'] } }, required: ['scope'] },
  async execute(args, ctx) {
    const scope = args && typeof args === 'object' ? (args as { scope?: unknown }).scope : undefined;
    if (scope !== 'session' && scope !== 'turn') return createToolError('归档范围无效', 'invalid_arguments');
    if (ctx.signal.aborted) return createToolError('已取消', 'cancelled');
    const triggerMessageId = (args as { triggerMessageId?: unknown }).triggerMessageId;
    if (triggerMessageId !== undefined && typeof triggerMessageId !== 'string') return createToolError('归档来源无效', 'invalid_arguments');
    const archived = triggerMessageId
      ? await archiveConversationToKnowledge(ctx.sessionId, scope, ctx.signal, { excludeMessageId: triggerMessageId })
      : await archiveConversationToKnowledge(ctx.sessionId, scope, ctx.signal);
    const result = withFileArtifact({
      success: true, output: buildArchiveConfirmation(archived),
      metadata: { documentId: archived.document.id, duplicateSuppressed: Boolean(archived.skippedDuplicate) },
    }, await buildFileArtifact(ctx.workspaceRoot, archived.document.filepath));
    return enforceToolEvidence(result, conversationArchiveTool.sideEffects!, ctx.workspaceRoot, { verifyDigest: true });
  },
};

export async function executeKnowledgeArchiveIntent(
  scope: KnowledgeArchiveScope,
  policy: PermissionPolicy,
  ctx: ToolContext,
  triggerMessageId?: string,
): Promise<ToolResult> {
  try {
    const args = { scope, ...(triggerMessageId ? { triggerMessageId } : {}) };
    const permission = await resolveToolPermission(conversationArchiveTool, policy, args, ctx.signal, {
      sessionId: ctx.sessionId, runId: ctx.runId, callId: ctx.callId,
    });
    if (permission === 'deny') return createToolError(ctx.signal.aborted ? '已取消' : '知识归档未获写入授权', ctx.signal.aborted ? 'cancelled' : 'permission_denied');
    return await conversationArchiveTool.execute(args, ctx);
  } catch (error) {
    return createToolError(error instanceof Error ? error.message : String(error), ctx.signal.aborted ? 'cancelled' : 'internal_error');
  }
}
