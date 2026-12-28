import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill } from '../../skills/loader';

const settings = vi.hoisted(() => ({ raw: '' }));
vi.mock('../../db/app-settings', () => ({
  getSetting: () => settings.raw,
  setSetting: (_key: string, value: string) => { settings.raw = value; },
}));
vi.mock('../../mcp/client', () => ({ getMcpToolDefinitions: async () => [] }));
vi.mock('../../skills/state', () => ({ getEnabledSkills: () => [] }));

import { savePluginSettings, TOOL_PLUGIN } from '../../config/plugins';
import { createBuiltinRegistry } from '../builtin';
import { getAgentRegistry, invalidateAgentRegistry, resolveAgentRegistry } from '../agent-registry';

describe('document plugin registry integration', () => {
  beforeEach(() => {
    settings.raw = '';
    invalidateAgentRegistry();
  });

  it('requires every builtin to have a plugin owner or an explicit core exception', () => {
    // These capabilities have their own authorization/configuration, independent of plugin switches.
    // A newly registered tool must make its ownership decision explicit here or in TOOL_PLUGIN.
    const core = [
      'read_file', 'ask_user', 'write_file', 'replace_text', 'list_dir',
      'recall_memory', 'search_worldbook', 'search_knowledge', 'save_memory',
      'create_scheduled_task', 'list_scheduled_tasks', 'delete_scheduled_task', 'update_agent_plan',
      'import_tasks_from_xlsx', 'create_user_task', 'list_user_tasks', 'update_user_task',
      'manage_goals', 'manage_commitments', 'build_daily_brief', 'build_evening_review',
      'transcribe_audio', 'list_data_sources', 'describe_data_source', 'propose_query_plan',
      'run_sql_query', 'update_data_dictionary', 'save_named_query', 'find_values',
      'export_query_result', 'run_named_query', 'schedule_named_query', 'look_at_image',
      'connect_erp', 'read_erp_context', 'prepare_erp_report', 'submit_erp_report', 'reconcile_erp_report',
    ];
    const owned = Object.keys(TOOL_PLUGIN);
    expect(core.filter((name) => owned.includes(name))).toEqual([]);
    expect([...core, ...owned].sort()).toEqual(createBuiltinRegistry().list().map((tool) => tool.name).sort());
  });

  it('rebuilds the actual builtin registry after disable, enable and readonly changes', async () => {
    for (const patch of [
      { docGen: true, filesystemMode: 'confirm' as const },
      { docGen: false },
      { docGen: true },
      { filesystemMode: 'readonly' as const },
      { filesystemMode: 'full' as const },
    ]) {
      const current = savePluginSettings(patch);
      const names = (await getAgentRegistry([])).list().map((tool) => tool.name);
      for (const name of ['gen_chart', 'update_docx_text', 'gen_docx', 'read_xlsx']) {
        expect(names.includes(name), `${JSON.stringify(current)}: ${name}`).toBe(current.docGen && current.filesystemMode !== 'readonly');
      }
      expect(names).toContain('read_file');
      expect(names).toContain('save_memory');
      expect(names).toContain('web_search');
    }
  });

  it.each(['gen_chart', 'update_docx_text'])('reports a missing required %s and restores the skill on enable', async (name) => {
    const skill: Skill = {
      id: 'document', name: 'Document', description: 'Document editing', version: '1.0.0',
      systemPromptFragment: 'Use the document tool.', allowedTools: [name], requiredTools: [name],
      trigger: 'manual', priority: 1, kind: 'capability', validationErrors: [],
    };
    savePluginSettings({ docGen: false });
    const disabled = await resolveAgentRegistry([skill]);
    expect(disabled.activeSkills).toEqual([]);
    expect(disabled.skillWarnings).toEqual([expect.stringContaining(`缺少工具 ${name}`)]);
    expect(disabled.registry.list().map((tool) => tool.name)).not.toContain(name);

    savePluginSettings({ docGen: true });
    const enabled = await resolveAgentRegistry([skill]);
    expect(enabled.activeSkills).toEqual([skill]);
    expect(enabled.skillWarnings).toEqual([]);
    expect(enabled.registry.list().map((tool) => tool.name)).toContain(name);
  });
});
