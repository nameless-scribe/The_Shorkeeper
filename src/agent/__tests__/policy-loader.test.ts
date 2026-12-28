import { beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import type { PluginSettings } from '../../config/plugins';
import type { ToolDefinition } from '../../tools/types';

const state = vi.hoisted(() => ({ vision: false, erp: false }));
vi.mock('../../db/app-settings', () => ({ getSetting: () => undefined }));
vi.mock('../../db/mcp-servers', () => ({ listEnabledMcpServers: () => [] }));
vi.mock('../../config/paths', () => ({ getWorkspaceDir: () => path.join(os.tmpdir(), 'sk-policy-test') }));
vi.mock('../../config/vision', () => ({ isVisionEnabled: () => state.vision }));
vi.mock('../../config/erp', () => ({ isErpEnabled: () => state.erp }));

import { buildPermissionPolicy } from '../policy-loader';
import { checkPermission } from '../permissions';
import { createBuiltinRegistry } from '../../tools/builtin';

const offline: PluginSettings = {
  webSearch: false, fetchUrl: false, lifeTools: false, docGen: true, bookkeeping: true, filesystemMode: 'confirm',
};
const erpTools = ['connect_erp', 'read_erp_context', 'prepare_erp_report', 'submit_erp_report', 'reconcile_erp_report'];
function tool(name: string): ToolDefinition {
  return { name, description: 'test', category: 'web', requiresPermission: ['network'], parameters: { type: 'object' },
    execute: async () => ({ success: true, output: 'ok' }) };
}

describe('capability-scoped network policy', () => {
  beforeEach(() => { state.vision = false; state.erp = false; });

  it('denies all network tools when all network capabilities are off', () => {
    const policy = buildPermissionPolicy(offline);
    for (const name of ['web_search', 'fetch_url', 'look_at_image', ...erpTools, 'unknown_network_tool']) {
      expect(checkPermission(tool(name), policy)).toBe('deny');
    }
  });

  it('accounts for every builtin declaring network access and refreshes changed capability switches', () => {
    state.vision = true;
    state.erp = true;
    const enabled = buildPermissionPolicy({ ...offline, webSearch: true, fetchUrl: true, lifeTools: true });
    expect([...enabled.networkToolNames!].sort()).toEqual(createBuiltinRegistry().list()
      .filter((entry) => entry.requiresPermission.includes('network')).map((entry) => entry.name).sort());
    state.vision = false;
    state.erp = false;
    const disabled = buildPermissionPolicy(offline);
    expect(disabled.network).toBe(false);
    expect(disabled.networkToolNames).toEqual([]);
  });

  it('lets vision work alone, retaining filesystem confirmation and an explicit network deny', () => {
    state.vision = true;
    const policy = buildPermissionPolicy(offline);
    const visionTool = { ...tool('look_at_image'), requiresPermission: ['filesystem:read', 'filesystem:write', 'network'] as ToolDefinition['requiresPermission'] };
    expect(checkPermission(visionTool, policy, { path: 'image.png' })).toBe('confirm');
    expect(checkPermission(visionTool, { ...policy, network: false }, { path: 'image.png' })).toBe('deny');
    expect(checkPermission(visionTool, { ...policy, filesystem: { ...policy.filesystem, writeAllowed: false } })).toBe('deny');
    for (const name of ['web_search', 'fetch_url', ...erpTools, 'unknown_network_tool']) {
      expect(checkPermission(tool(name), policy)).toBe('deny');
    }
  });

  it('lets enabled ERP work alone without enabling unrelated network tools', () => {
    state.erp = true;
    const policy = buildPermissionPolicy(offline);
    for (const name of erpTools) expect(checkPermission(tool(name), policy)).toBe('allow');
    for (const name of ['web_search', 'fetch_url', 'look_at_image', 'unknown_network_tool']) {
      expect(checkPermission(tool(name), policy)).toBe('deny');
    }
    expect(checkPermission({ ...tool('connect_erp'), requiresPermission: ['network', 'automation'] }, policy)).toBe('confirm');
  });

  it.each([
    ['webSearch', ['web_search']], ['fetchUrl', ['fetch_url']], ['lifeTools', ['get_weather', 'translate']],
  ] as const)('enables only the network tools belonging to %s', (setting, allowed) => {
    const policy = buildPermissionPolicy({ ...offline, [setting]: true });
    for (const name of ['web_search', 'fetch_url', 'get_weather', 'translate', 'look_at_image', ...erpTools, 'unknown_network_tool']) {
      expect(checkPermission(tool(name), policy)).toBe((allowed as readonly string[]).includes(name) ? 'allow' : 'deny');
    }
  });
});
