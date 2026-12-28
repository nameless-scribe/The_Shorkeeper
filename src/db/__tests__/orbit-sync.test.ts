import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../index';
import { openNativeDatabase } from '../native-adapter';
import { runMigrations, type MigrationDatabase } from '../migrate';
import { createSession, deleteEmptySessions, deleteSession } from '../repositories/sessions';
import { insertMessage, listMessages } from '../repositories/messages';
import {
  applyPage, changeSelection, makePrivate, pendingPage, savePublicText,
  selectSession, selection, syncSummary, SyncConflict,
} from '../repositories/orbit-sync';
import type { SyncChange } from '../../shared/orbit';

const adapters = [
  { name: 'sql.js', open: (file: string) => openDatabase(file) },
  { name: 'native', open: async (file: string) => openNativeDatabase(file, { allowExisting: true }) },
] as const;
const incoming = (revision: number): SyncChange => ({
  id: randomUUID(), source: 'web', role: 'user', content: '网页测试', revision,
});

for (const adapter of adapters) {
  describe('Orbit session sync · ' + adapter.name, () => {
    let directory: string;
    let file: string;
    let db: MigrationDatabase & { close(): void };
    let id: string;
    beforeEach(async () => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-orbit-'));
      file = path.join(directory, 'test.db');
      db = await adapter.open(file);
      id = createSession(db).id;
    });
    afterEach(() => {
      db?.close();
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    });

    it('migrates 0034 without exposing old chats and can safely re-open', async () => {
      insertMessage(id, 'user', '旧版私有记录', null, db);
      db.exec(`DROP TABLE orbit_public_messages;
        DROP TABLE orbit_sync_sessions;
        ALTER TABLE sessions DROP COLUMN orbit_private;
        DELETE FROM schema_migrations WHERE name = '0035_orbit_session_sync.sql';`);
      expect(runMigrations(db)).toContain('0035_orbit_session_sync.sql');
      expect(runMigrations(db)).toEqual([]);
      db.close();
      db = await adapter.open(file);
      expect(listMessages(id, db)[0].content).toBe('旧版私有记录');
      expect(syncSummary(id, db)).toMatchObject({ state: 'local', preview: 0, pending: 0 });
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    });

    it('excludes private, independent, other-session and system data before constructing a queue', () => {
      const other = createSession(db).id;
      insertMessage(id, 'user', '独立模式正文与附件', null, db);
      insertMessage(id, 'system', '人设', null, db);
      savePublicText(other, 'user', '未选择', false, db);
      makePrivate(other, db);
      expect(() => savePublicText(other, 'user', '绝不上传', false, db)).toThrow(SyncConflict);
      expect(() => selectSession(other, randomUUID(), randomUUID(), 0, db)).toThrow(SyncConflict);
      expect(syncSummary(other, db)).toMatchObject({ state: 'private', pending: 0, preview: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM orbit_public_messages').get()?.n).toBe(0);
      savePublicText(id, 'assistant', '公开答复', false, db);
      expect(() => selectSession(id, randomUUID(), randomUUID(), 0, db)).toThrow(SyncConflict);
      expect(selection(db)).toBeUndefined();
      const share = selectSession(id, randomUUID(), randomUUID(), 1, db);
      insertMessage(id, 'assistant', '独立模式回复', null, db);
      expect(pendingPage(share, db).map(item => item.content)).toEqual(['公开答复']);
      expect(() => deleteSession(id, db)).toThrow('先');
    });

    it('protects selected empty sessions during bulk cleanup until the stop is confirmed', () => {
      const share = selectSession(id, randomUUID(), randomUUID(), 0, db);
      const other = createSession(db).id;
      expect(deleteEmptySessions({}, db).deletedIds).toEqual([other]);
      for (const state of ['conflict', 'closing'] as const) {
        changeSelection(share, state, db);
        expect(deleteEmptySessions({}, db).deletedCount).toBe(0);
        expect(() => deleteSession(id, db)).toThrow('先');
      }
      changeSelection(share, 'closed', db);
      expect(deleteEmptySessions({}, db).deletedIds).toEqual([id]);
    });

    it('survives an offline restart and commits a remote append and local receipt in canonical order', async () => {
      const share = selectSession(id, randomUUID(), randomUUID(), 0, db);
      const local = savePublicText(id, 'user', '桌面测试', true, db);
      db.close();
      db = await adapter.open(file);
      expect(pendingPage(share, db)).toMatchObject([{ id: local.id }]);
      const remote = incoming(1);
      const own: SyncChange = { ...remote, source: 'desktop', revision: 2, id: local.id, content: local.content };
      expect(() => applyPage(share, 0, [remote, { ...own, content: '内容不一致' }], db)).toThrow(SyncConflict);
      expect(syncSummary(id, db)).toMatchObject({ cursor: 0, pending: 1 });
      expect(listMessages(id, db)).toHaveLength(1);
      applyPage(share, 0, [remote, own], db);
      expect(() => applyPage(share, 0, [remote, own], db)).toThrow(SyncConflict);
      expect(listMessages(id, db).map(item => item.content)).toEqual(['网页测试', '桌面测试']);
      expect(syncSummary(id, db)).toMatchObject({ cursor: 2, pending: 0 });
      expect(pendingPage(share, db)).toEqual([]);
    });

    it('rolls back the local message if enqueuing fails and never revives a closed queue', () => {
      const share = selectSession(id, randomUUID(), randomUUID(), 0, db);
      db.exec(`CREATE TRIGGER reject_queued BEFORE INSERT ON orbit_public_messages
        BEGIN SELECT RAISE(ABORT, 'test failure'); END;`);
      expect(() => savePublicText(id, 'user', '写入失败', true, db)).toThrow();
      expect(listMessages(id, db)).toHaveLength(0);
      db.exec('DROP TRIGGER reject_queued');
      savePublicText(id, 'user', '留在本机', true, db);
      changeSelection(share, 'closing', db);
      expect(pendingPage(share, db)).toEqual([]);
      expect(() => applyPage(share, 0, [incoming(1)], db)).toThrow(SyncConflict);
      changeSelection(share, 'closed', db);
      changeSelection(share, 'active', db);
      expect(selection(db)).toBeUndefined();
      const next = selectSession(id, randomUUID(), randomUUID(), 0, db);
      expect(pendingPage(next, db)).toEqual([]);
      expect(listMessages(id, db)).toHaveLength(1);
      changeSelection(next, 'closed', db);
      deleteSession(id, db);
      expect(db.prepare('SELECT COUNT(*) AS n FROM orbit_public_messages').get()?.n).toBe(0);
    });
  });
}
