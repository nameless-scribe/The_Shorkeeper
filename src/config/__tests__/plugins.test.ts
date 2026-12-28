import { describe, expect, it } from 'vitest';
import { isPluginToolEnabled, type PluginSettings } from '../plugins';

const base: PluginSettings = {
  webSearch: true,
  fetchUrl: true,
  docGen: true,
  bookkeeping: true,
  lifeTools: true,
  filesystemMode: 'confirm',
};

describe('plugin settings', () => {
  it.each(['readonly', 'confirm', 'full'] as const)('disables all document tools when the plugin is off in %s mode', (filesystemMode) => {
    for (const name of ['read_xlsx', 'update_xlsx_cells', 'convert_to_markdown', 'gen_markdown', 'gen_docx', 'update_docx_text', 'gen_xlsx', 'gen_pdf', 'gen_chart']) {
      expect(isPluginToolEnabled(name, { ...base, docGen: false, filesystemMode }), name).toBe(false);
    }
  });

  it.each(['gen_chart', 'update_docx_text'])('respects each filesystem mode for %s', (name) => {
    expect(isPluginToolEnabled(name, { ...base, filesystemMode: 'readonly' })).toBe(false);
    expect(isPluginToolEnabled(name, { ...base, filesystemMode: 'confirm' })).toBe(true);
    expect(isPluginToolEnabled(name, { ...base, filesystemMode: 'full' })).toBe(true);
  });

  it('disables web_search when plugin off', () => {
    expect(isPluginToolEnabled('web_search', { ...base, webSearch: false })).toBe(false);
  });

  it('blocks write_file in readonly mode', () => {
    expect(isPluginToolEnabled('write_file', { ...base, filesystemMode: 'readonly' })).toBe(false);
    expect(isPluginToolEnabled('write_file', { ...base, filesystemMode: 'full' })).toBe(true);
  });

  it('blocks gen tools when docGen off', () => {
    expect(isPluginToolEnabled('gen_xlsx', { ...base, docGen: false })).toBe(false);
    expect(isPluginToolEnabled('read_xlsx', { ...base, docGen: false })).toBe(false);
    expect(isPluginToolEnabled('convert_to_markdown', { ...base, docGen: false })).toBe(false);
  });

  it('keeps core memory tools enabled', () => {
    expect(isPluginToolEnabled('save_memory', base)).toBe(true);
    expect(isPluginToolEnabled('recall_memory', base)).toBe(true);
  });
});
