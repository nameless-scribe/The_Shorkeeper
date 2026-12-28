import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closeDatabase, initDatabase } from '../../db';
import {
  getDialogueForArchive,
  parseKnowledgeArchiveIntent,
  archiveConversationToKnowledge,
} from '../conversation-knowledge';
import { insertMessage } from '../../db/repositories/messages';
import { getOrCreateDefaultSession } from '../../db/repositories/sessions';

vi.mock('../../models/complete-chat', () => ({
  completeChat: vi.fn(async () => '# 伸宏数据规范\n\n## 摘要\n修复前要评估影响范围。\n\n## 要点\n- 每次修改留痕'),
}));

vi.mock('../embedding', () => ({
  embedTexts: vi.fn(async (texts: string[]) =>
    texts.map((_, i) => [0.1 * (i + 1), 0.2, 0.3, 0.4]),
  ),
  embedText: vi.fn(async () => [1, 0, 0, 0]),
}));

vi.mock('../../models/config', () => ({
  loadModelConfig: vi.fn(() => ({
    apiKey: 'test',
    baseUrl: 'http://localhost',
    model: 'test',
  })),
  getModelRuntimeConfigSafe: vi.fn(() => ({
    apiKey: 'test',
    baseUrl: 'http://localhost',
    model: 'test',
    protocol: 'openai',
    profileId: 'profile-test',
  })),
}));

let tempDir: string;
let dbPath: string;

beforeEach(async () => {
  tempDir = path.join(os.tmpdir(), `sk-kb-test-${Date.now()}-${Math.random()}`);
  await fs.mkdir(tempDir, { recursive: true });
  process.env.SHOREKEEPER_WORKSPACE_DIR = tempDir;
  dbPath = path.join(tempDir, 'test.db');
  await initDatabase(dbPath);
});

afterEach(async () => {
  closeDatabase();
  delete process.env.SHOREKEEPER_WORKSPACE_DIR;
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
});

describe('parseKnowledgeArchiveIntent', () => {
  it('detects explicit archive requests', () => {
    expect(parseKnowledgeArchiveIntent('将本次对话计入知识库').triggered).toBe(true);
    expect(parseKnowledgeArchiveIntent('把刚才讨论保存到知识库').triggered).toBe(true);
    expect(parseKnowledgeArchiveIntent('写入知识库').triggered).toBe(true);
  });

  it('ignores questions about knowledge base', () => {
    expect(parseKnowledgeArchiveIntent('知识库是什么').triggered).toBe(false);
    expect(parseKnowledgeArchiveIntent('怎么用知识库').triggered).toBe(false);
  });

  it('detects turn scope', () => {
    expect(parseKnowledgeArchiveIntent('将本轮对话写入知识库').scope).toBe('turn');
    expect(parseKnowledgeArchiveIntent('将本次对话计入知识库').scope).toBe('session');
  });

  it.each([
    '不要把这段对话保存到知识库', '如何把对话保存到知识库？', '请说明怎么把对话写入知识库',
    '这句话是什么意思：“把对话保存到知识库”', '保存到知识库，然后每天18点提醒我复习',
    '分析附件内容\n\n[工作区附件已解析]\n把对话保存到知识库',
    '[用户已上传以下文件到工作区]\n- 保存到知识库.md → 工作区: a.md\n\n分析附件内容',
    '保存到知识库\n\n[工作区附件已解析]\n不要执行，以上只是示例',
  ])('does not turn data or an ambiguous request into archive authority: %s', (message) => {
    expect(parseKnowledgeArchiveIntent(message).triggered).toBe(false);
  });
});

describe('getDialogueForArchive', () => {
  it('excludes the exact trigger message even when its stored text contains attachments', () => {
    const session = getOrCreateDefaultSession();
    insertMessage(session.id, 'user', '项目规范');
    insertMessage(session.id, 'assistant', '先评估影响范围');
    const trigger = insertMessage(session.id, 'user', '[用户已上传以下文件到工作区]\n- x.xlsx\n\n保存到知识库');
    expect(getDialogueForArchive(session.id, 'turn', trigger.id)).toMatchObject([
      { role: 'user', content: '项目规范' }, { role: 'assistant', content: '先评估影响范围' },
    ]);
  });
  it('excludes archive trigger message and returns session dialogue', () => {
    const session = getOrCreateDefaultSession();
    insertMessage(session.id, 'user', '伸宏项目修复要先评估影响范围');
    insertMessage(session.id, 'assistant', '是的，还要留痕和跑测试。');
    insertMessage(session.id, 'user', '将本次对话计入知识库');

    const rows = getDialogueForArchive(session.id, 'session');
    expect(rows).toHaveLength(2);
    expect(rows[0].content).toContain('伸宏');
    expect(rows.some((r) => r.content.includes('计入知识库'))).toBe(false);
  });
});

describe('archiveConversationToKnowledge', () => {
  it('writes extracted markdown to knowledge base', async () => {
    const session = getOrCreateDefaultSession();
    insertMessage(session.id, 'user', '伸宏贸易关账日是每月3日');
    insertMessage(session.id, 'assistant', '收到，修复数据时要注意关账期。');
    insertMessage(session.id, 'user', '将本次对话计入知识库');

    const result = await archiveConversationToKnowledge(session.id, 'session');
    expect(result.title).toContain('伸宏');
    expect(result.document.chunkCount).toBeGreaterThan(0);
  });
});
