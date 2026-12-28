import { getSetting, setSetting } from '../db/app-settings';

export type FilesystemMode = 'readonly' | 'confirm' | 'full';

export interface PluginSettings {
  webSearch: boolean;
  fetchUrl: boolean;
  docGen: boolean;
  bookkeeping: boolean;
  lifeTools: boolean;
  filesystemMode: FilesystemMode;
}

const SETTINGS_KEY = 'plugins.settings';

const DEFAULTS: PluginSettings = {
  webSearch: true,
  fetchUrl: true,
  docGen: true,
  bookkeeping: true,
  lifeTools: true,
  filesystemMode: 'confirm',
};

export const TOOL_PLUGIN: Readonly<Record<string, keyof Pick<PluginSettings, 'webSearch' | 'fetchUrl' | 'docGen' | 'bookkeeping' | 'lifeTools'>>> = {
  web_search: 'webSearch',
  fetch_url: 'fetchUrl',
  read_xlsx: 'docGen',
  update_xlsx_cells: 'docGen',
  convert_to_markdown: 'docGen',
  gen_markdown: 'docGen',
  gen_docx: 'docGen',
  update_docx_text: 'docGen',
  gen_xlsx: 'docGen',
  gen_pdf: 'docGen',
  gen_chart: 'docGen',
  bookkeeping: 'bookkeeping',
  travel_plan: 'lifeTools',
  get_weather: 'lifeTools',
  translate: 'lifeTools',
};

// read_xlsx also writes an extracted JSON artifact; it is not a pure read.
const FILESYSTEM_WRITE_TOOLS = new Set([
  'write_file', 'replace_text', 'read_xlsx', 'update_xlsx_cells',
  'convert_to_markdown', 'gen_markdown', 'gen_docx', 'update_docx_text',
  'gen_xlsx', 'gen_pdf', 'gen_chart',
]);

export function getPluginSettings(): PluginSettings {
  const raw = getSetting(SETTINGS_KEY);
  if (!raw) return { ...DEFAULTS };

  try {
    const parsed = JSON.parse(raw) as Partial<PluginSettings>;
    return {
      webSearch: parsed.webSearch ?? DEFAULTS.webSearch,
      fetchUrl: parsed.fetchUrl ?? DEFAULTS.fetchUrl,
      docGen: parsed.docGen ?? DEFAULTS.docGen,
      bookkeeping: parsed.bookkeeping ?? DEFAULTS.bookkeeping,
      lifeTools: parsed.lifeTools ?? DEFAULTS.lifeTools,
      filesystemMode: parsed.filesystemMode ?? DEFAULTS.filesystemMode,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function savePluginSettings(patch: Partial<PluginSettings>): PluginSettings {
  const next = { ...getPluginSettings(), ...patch };
  setSetting(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function isPluginToolEnabled(toolName: string, settings: PluginSettings): boolean {
  if (settings.filesystemMode === 'readonly' && FILESYSTEM_WRITE_TOOLS.has(toolName)) {
    return false;
  }

  const pluginKey = TOOL_PLUGIN[toolName];
  if (!pluginKey) return true;

  if (!settings[pluginKey]) return false;

  return true;
}

export function pluginSettingsCacheKey(settings: PluginSettings): string {
  return JSON.stringify(settings);
}

export function needsNetwork(settings: PluginSettings): boolean {
  return settings.webSearch || settings.fetchUrl || settings.lifeTools;
}
