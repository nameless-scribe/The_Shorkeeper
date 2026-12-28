import { getPluginSettings, type PluginSettings } from '../config/plugins';
import { isVisionEnabled } from '../config/vision';
import { isErpEnabled } from '../config/erp';
import { listEnabledMcpServers } from '../db/mcp-servers';
import { ensureWorkspaceDir } from './permissions';
import type { PermissionPolicy } from './types';

export function buildPermissionPolicy(settings: PluginSettings = getPluginSettings()): PermissionPolicy {
  const mode = settings.filesystemMode;
  // Independent capabilities authorize only their own tools. Enabling vision or
  // ERP must neither depend on web plugins nor grant unrelated network access.
  const networkToolNames: string[] = [];
  if (settings.webSearch) networkToolNames.push('web_search');
  if (settings.fetchUrl) networkToolNames.push('fetch_url');
  if (settings.lifeTools) networkToolNames.push('get_weather', 'translate');
  if (isVisionEnabled()) networkToolNames.push('look_at_image');
  if (isErpEnabled()) networkToolNames.push('connect_erp', 'read_erp_context', 'prepare_erp_report', 'submit_erp_report', 'reconcile_erp_report');
  return {
    filesystem: {
      allowedRoots: [ensureWorkspaceDir()],
      writeAllowed: mode !== 'readonly',
      requireConfirmOnWrite: mode === 'confirm',
    },
    network: networkToolNames.length > 0,
    networkToolNames,
    mcp: listEnabledMcpServers().length > 0,
    // Creating/deleting background automation changes future app behaviour,
    // so it always needs an explicit approval in the current desktop client.
    automation: {
      allowed: true,
      requireConfirm: true,
    },
    // No shell tool is currently exposed. Keep the policy deny-by-default so
    // a future tool cannot accidentally become executable by adding a flag.
    shell: {
      allowed: false,
      requireConfirm: true,
    },
  };
}
