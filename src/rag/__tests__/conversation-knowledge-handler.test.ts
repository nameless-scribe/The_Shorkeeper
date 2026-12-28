import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../tools/types';
import type { PermissionPolicy } from '../../agent/types';
import { setPermissionConfirmer } from '../../agent/permissions';

const archive = vi.hoisted(() => vi.fn());
vi.mock('../conversation-knowledge', () => ({
  archiveConversationToKnowledge: archive,
  buildArchiveConfirmation: () => '已归档',
}));
vi.mock('../../db/state', () => ({ isDatabaseReady: () => false }));
import { conversationArchiveTool, executeKnowledgeArchiveIntent } from '../conversation-knowledge-handler';

describe('knowledge archive shortcut execution boundary', () => {
  let root: string;
  let ctx: ToolContext;
  let policy: PermissionPolicy;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-archive-boundary-'));
    ctx = { sessionId: 's', runId: 'r', callId: 'c', workspaceRoot: root, signal: new AbortController().signal };
    policy = { filesystem: { allowedRoots: [root], writeAllowed: true, requireConfirmOnWrite: true },
      network: false, mcp: false, automation: { allowed: false, requireConfirm: true }, shell: { allowed: false, requireConfirm: true } };
    archive.mockReset();
    archive.mockImplementation(async () => {
      await fs.writeFile(path.join(root, 'archive.md'), '# verified test document');
      return { document: { id: 'doc-1', filepath: 'archive.md' }, title: 'test' };
    });
  });
  afterEach(async () => {
    setPermissionConfirmer(async () => false);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not call the extraction or import service in readonly mode', async () => {
    const confirmer = vi.fn(async () => true);
    setPermissionConfirmer(confirmer);
    policy.filesystem.writeAllowed = false;
    expect(await executeKnowledgeArchiveIntent('session', policy, ctx)).toMatchObject({ success: false, errorCategory: 'permission_denied' });
    expect(confirmer).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });

  it.each([true, false])('honors confirmation=%s and returns verified evidence only on success', async (approved) => {
    const confirmer = vi.fn(async () => approved);
    setPermissionConfirmer(confirmer);
    const result = await executeKnowledgeArchiveIntent('turn', policy, ctx);
    expect(confirmer).toHaveBeenCalledOnce();
    expect(confirmer).toHaveBeenCalledWith(conversationArchiveTool.name, { scope: 'turn' }, ctx.signal,
      expect.objectContaining({ sessionId: 's', runId: 'r', callId: 'c' }));
    expect(archive).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(result.success).toBe(approved);
    if (approved) {
      expect(archive).toHaveBeenCalledWith('s', 'turn', ctx.signal);
      expect(result.artifacts?.[0]).toMatchObject({ relativePath: 'archive.md', size: 24, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    }
  });

  it('preserves full filesystem mode without an extra prompt', async () => {
    policy.filesystem.requireConfirmOnWrite = false;
    const confirmer = vi.fn(async () => false);
    setPermissionConfirmer(confirmer);
    expect((await executeKnowledgeArchiveIntent('session', policy, ctx)).success).toBe(true);
    expect(confirmer).not.toHaveBeenCalled();
    expect(archive).toHaveBeenCalledOnce();
  });

  it('rejects a claimed archive when its artifact does not exist', async () => {
    setPermissionConfirmer(async () => true);
    archive.mockResolvedValue({ document: { id: 'missing', filepath: 'missing.md' } });
    expect(await executeKnowledgeArchiveIntent('session', policy, ctx)).toMatchObject({ success: false });
  });

  it('does not archive after cancellation or invalid scope', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await executeKnowledgeArchiveIntent('session', policy, { ...ctx, signal: controller.signal }))
      .toMatchObject({ success: false, errorCategory: 'cancelled' });
    expect(await conversationArchiveTool.execute({ scope: 'all-sessions' }, ctx)).toMatchObject({ success: false, errorCategory: 'invalid_arguments' });
    expect(archive).not.toHaveBeenCalled();
  });
});
