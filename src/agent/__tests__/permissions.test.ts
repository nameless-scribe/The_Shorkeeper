import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkFilesystemRead,
  checkPermission,
  confirmPermission,
  resolveToolPermission,
  setPermissionConfirmer,
} from '../permissions';
import path from 'node:path';
import os from 'node:os';
import type { ToolDefinition } from '../../tools/types';
import type { PermissionFlag, PermissionPolicy } from '../types';

describe('permissions', () => {
  afterEach(() => setPermissionConfirmer(async () => false));
  const root = path.join(os.tmpdir(), 'sk-perm-workspace');
  const policy = {
    filesystem: { allowedRoots: [root], writeAllowed: true, requireConfirmOnWrite: true },
    network: true,
    mcp: false,
    automation: { allowed: true, requireConfirm: true },
    shell: { allowed: false, requireConfirm: true },
  };

  const mixedTool: ToolDefinition = {
    name: 'mixed', description: 'test', category: 'file', parameters: { type: 'object' },
    requiresPermission: [], execute: async () => ({ success: true, output: 'ok' }),
  };

  for (const confirmFlag of ['filesystem:write', 'automation', 'shell'] as PermissionFlag[]) {
    for (const deniedFlag of ['network', 'mcp', 'filesystem:read'] as PermissionFlag[]) {
      it(`denies ${deniedFlag} before confirming ${confirmFlag}, in either order`, async () => {
        const confirmer = vi.fn(async () => true);
        setPermissionConfirmer(confirmer);
        const deniedPolicy: PermissionPolicy = {
          ...policy, network: false, mcp: false,
          shell: { allowed: true, requireConfirm: true },
        };
        const args = { path: deniedFlag === 'filesystem:read' ? '../../../outside.txt' : 'note.txt' };
        for (const flags of [[confirmFlag, deniedFlag], [deniedFlag, confirmFlag]]) {
          const tool = { ...mixedTool, requiresPermission: flags };
          expect(checkPermission(tool, deniedPolicy, args)).toBe('deny');
          expect(await resolveToolPermission(tool, deniedPolicy, args)).toBe('deny');
        }
        expect(confirmer).not.toHaveBeenCalled();
      });
    }
  }

  it('asks once when several flags need confirmation and all are allowed', async () => {
    const confirmer = vi.fn(async () => true);
    setPermissionConfirmer(confirmer);
    const tool = { ...mixedTool, requiresPermission: ['filesystem:write', 'automation', 'network'] as PermissionFlag[] };
    expect(await resolveToolPermission(tool, policy, { path: 'note.txt' })).toBe('allow');
    expect(confirmer).toHaveBeenCalledOnce();
  });

  it('confirms a high-risk action of a read-default tool without prompting for its read action', () => {
    const tool: ToolDefinition = {
      ...mixedTool,
      sideEffects: { risk: 'read', idempotent: true, supportsPreview: false, reversible: 'none', evidence: 'output' },
      describeCall: (args) => (args as { action: string }).action === 'send' ? { risk: 'high' } : {},
    };
    expect(checkPermission(tool, policy, { action: 'send' })).toBe('confirm');
    expect(checkPermission(tool, policy, { action: 'read' })).toBe('allow');
    expect(checkPermission({ ...tool, requiresPermission: ['network'] }, { ...policy, network: false }, { action: 'send' })).toBe('deny');
  });

  it('never downgrades mandatory confirmation declared by the tool', () => {
    const tool: ToolDefinition = {
      ...mixedTool,
      sideEffects: { risk: 'high', idempotent: false, supportsPreview: false, reversible: 'none', evidence: 'output' },
      describeCall: () => ({ risk: 'read' }),
    };
    expect(checkPermission(tool, policy, {})).toBe('confirm');
  });

  it('uses the action risk in shortcut approval and rejects strict tools needing an execution receipt', async () => {
    const confirmer = vi.fn(async () => true);
    setPermissionConfirmer(confirmer);
    const tool: ToolDefinition = { ...mixedTool, describeCall: () => ({ risk: 'high' }) };
    expect(await resolveToolPermission(tool, policy, {})).toBe('allow');
    expect(confirmer).toHaveBeenCalledWith('mixed', {}, undefined, expect.objectContaining({ risk: 'high' }));
    confirmer.mockClear();
    await expect(resolveToolPermission({ ...tool, describeCall: () => ({ risk: 'high', requiresPersistentApproval: true }) }, policy, {}))
      .rejects.toThrow('严格审批');
    expect(confirmer).not.toHaveBeenCalled();
  });

  it('rejects approval arriving after cancellation and does not prompt for an already cancelled call', async () => {
    const controller = new AbortController();
    const confirmer = vi.fn(async () => { controller.abort(); return true; });
    setPermissionConfirmer(confirmer);
    const tool = { ...mixedTool, requiresPermission: ['automation'] as PermissionFlag[] };
    expect(await resolveToolPermission(tool, policy, {}, controller.signal)).toBe('deny');
    expect(await resolveToolPermission(tool, policy, {}, controller.signal)).toBe('deny');
    expect(confirmer).toHaveBeenCalledOnce();
  });

  it('allows paths inside workspace', () => {
    expect(checkFilesystemRead('notes/readme.md', policy)).toBe('allow');
  });

  it('denies paths outside workspace', () => {
    expect(checkFilesystemRead('../../../Windows/System32', policy)).toBe('deny');
  });

  it('checks every filesystem path argument, including output_path', () => {
    const tool: ToolDefinition = {
      name: 'convert_to_markdown',
      description: 'test',
      category: 'doc',
      requiresPermission: ['filesystem:read', 'filesystem:write'],
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: '' }),
    };

    expect(
      checkPermission(tool, policy, {
        path: 'source.docx',
        output_path: '../../../outside.md',
      }),
    ).toBe('deny');
  });

  it('requires confirmation for automation and denies shell by default', () => {
    const automationTool: ToolDefinition = {
      name: 'create_scheduled_task',
      description: 'test',
      category: 'life',
      requiresPermission: ['automation'],
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: '' }),
    };
    const shellTool: ToolDefinition = {
      ...automationTool,
      name: 'shell',
      requiresPermission: ['shell'],
    };

    expect(checkPermission(automationTool, policy, {})).toBe('confirm');
    expect(checkPermission(shellTool, policy, {})).toBe('deny');
  });

  it('resolves confirmable permissions through the shared confirmer', async () => {
    const tool: ToolDefinition = {
      name: 'create_scheduled_task',
      description: 'test',
      category: 'life',
      requiresPermission: ['automation'],
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: '' }),
    };

    setPermissionConfirmer(async () => true);
    await expect(resolveToolPermission(tool, policy, {})).resolves.toBe('allow');
    setPermissionConfirmer(async () => false);
    await expect(resolveToolPermission(tool, policy, {})).resolves.toBe('deny');
    setPermissionConfirmer(async () => false);
  });

  it('rejects a new file below a symlink that escapes the workspace', async () => {
    const fs = await import('node:fs/promises');
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-perm-link-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-perm-outside-'));
    await fs.symlink(outside, path.join(workspace, 'linked'), 'junction');

    const tool: ToolDefinition = {
      name: 'write_file',
      description: 'test',
      category: 'file',
      requiresPermission: ['filesystem:write'],
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: '' }),
    };

    expect(checkPermission(tool, { ...policy, filesystem: { ...policy.filesystem, allowedRoots: [workspace] } }, {
      path: 'linked/new.txt',
    })).toBe('deny');
  });

  it('passes the run abort signal into permission confirmation', async () => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    setPermissionConfirmer(async (_toolName, _args, signal) => {
      received = signal;
      return false;
    });

    await confirmPermission('write_file', { path: 'notes.md' }, controller.signal);

    expect(received).toBe(controller.signal);
    setPermissionConfirmer(async () => false);
  });
});
