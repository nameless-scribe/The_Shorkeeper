import { randomUUID } from 'node:crypto';
import { getDatabase, type AppDatabase } from '../index';
import type { OrbitSyncRow } from '../schema';
import type { SyncChange, SyncStatus } from '../../shared/orbit';
import { insertMessage } from './messages';

export class SyncConflict extends Error {}

export function selection(db: AppDatabase = getDatabase()): OrbitSyncRow | undefined {
  return db.prepare("SELECT * FROM orbit_sync_sessions WHERE state <> 'closed'").get() as unknown as OrbitSyncRow | undefined;
}

export function isLocalOnly(id: string, db: AppDatabase = getDatabase()): boolean {
  return db.prepare('SELECT orbit_private FROM sessions WHERE id = ?').get(id)?.orbit_private !== 0;
}

function eligible(id: string, db: AppDatabase) {
  const row = db.prepare(
    "SELECT COUNT(*) AS total FROM orbit_public_messages WHERE session_id = ? AND share_id IS NULL AND origin = 'desktop'",
  ).get(id);
  return Number(row?.total ?? 0);
}

export function syncSummary(id: string, db: AppDatabase = getDatabase()):
    Omit<SyncStatus, 'link' | 'busy'> {
  const active = selection(db);
  const own = active?.session_id === id;
  const last = own ? active : db.prepare(
    'SELECT * FROM orbit_sync_sessions WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  ).get(id) as unknown as OrbitSyncRow | undefined;
  const local = isLocalOnly(id, db);
  const pending = own && (active.state === 'active' || active.state === 'conflict')
    ? db.prepare('SELECT COUNT(*) AS total FROM orbit_public_messages WHERE share_id = ? AND revision IS NULL')
      .get(active.share_id)?.total : 0;
  return {
    sessionId: id, state: local ? 'private' : active && !own ? 'another' : last?.state ?? 'local',
    preview: local ? 0 : eligible(id, db), pending: Number(pending),
    cursor: last?.cursor ?? 0, lastSuccess: last?.last_success ?? null, suffix: last?.share_id.slice(-8) ?? null,
  };
}

export function makePrivate(id: string, db: AppDatabase = getDatabase()): void {
  db.transaction(() => {
    if (selection(db)?.session_id === id) throw new SyncConflict('请先停止同步');
    db.prepare('UPDATE sessions SET orbit_private = 1 WHERE id = ?').run(id);
    db.prepare('DELETE FROM orbit_public_messages WHERE session_id = ? AND share_id IS NULL').run(id);
  });
}

export function selectSession(id: string, device: string, grant: string, count: number, db: AppDatabase = getDatabase()) {
  return db.transaction(() => {
    if (selection(db) || isLocalOnly(id, db) || eligible(id, db) !== count) throw new SyncConflict('请重新核对会话');
    const share = randomUUID();
    db.prepare(`INSERT INTO orbit_sync_sessions (share_id, session_id, device_id, grant_id, state, created_at)
      VALUES (?, ?, ?, ?, 'active', ?)`).run(share, id, device, grant, Date.now());
    db.prepare(`UPDATE orbit_public_messages SET share_id = ?
      WHERE session_id = ? AND share_id IS NULL AND origin = 'desktop'`).run(share, id);
    return share;
  });
}

export function changeSelection(share: string, state: OrbitSyncRow['state'], db: AppDatabase = getDatabase()) {
  db.prepare("UPDATE orbit_sync_sessions SET state = ? WHERE share_id = ? AND state <> 'closed'").run(state, share);
}

/** Only call for managed public turns or a deliberately submitted cross-device text note. */
export function savePublicText(id: string, role: 'user' | 'assistant', content: string, note = false,
  db: AppDatabase = getDatabase()) {
  return db.transaction(() => {
    if (isLocalOnly(id, db) || !content.trim() || content.length > 16384 || content.includes('\0')) {
      throw new SyncConflict('本会话不可发送公开文字');
    }
    const active = selection(db);
    const share = active?.session_id === id && active.state === 'active' ? active.share_id : null;
    if (note && !share) throw new SyncConflict('当前会话未开启同步');
    const message = insertMessage(id, role, content, null, db);
    db.prepare(`INSERT INTO orbit_public_messages (message_id, session_id, wire_id, origin, share_id)
      VALUES (?, ?, ?, 'desktop', ?)`).run(message.id, id, message.id, share);
    return message;
  });
}

export function pendingPage(share: string, db: AppDatabase = getDatabase()) {
  return db.prepare(`SELECT p.wire_id AS id, m.role, m.content
    FROM orbit_public_messages p JOIN messages m ON p.message_id = m.id AND m.session_id = p.session_id
    JOIN orbit_sync_sessions s ON s.share_id = p.share_id AND s.session_id = p.session_id
    JOIN sessions l ON l.id = s.session_id
    WHERE s.share_id = ? AND s.state = 'active' AND l.orbit_private = 0
      AND p.origin = 'desktop' AND p.revision IS NULL AND m.role IN ('user', 'assistant')
    ORDER BY p.rowid LIMIT 10`).all(share).map(row => ({
    id: String(row.id), role: String(row.role), content: String(row.content), privacy: 'public',
  }));
}

/** The receipt and every imported message commit together. Never advance on a partial or mismatched page. */
export function applyPage(share: string, cursor: number, changes: SyncChange[], db: AppDatabase = getDatabase()) {
  db.transaction(() => {
    const active = selection(db);
    if (active?.share_id !== share || active.state !== 'active' || active.cursor !== cursor
        || isLocalOnly(active.session_id, db)) throw new SyncConflict();
    let next = cursor;
    for (const change of changes) {
      if (change.revision !== ++next) throw new SyncConflict();
      const existing = db.prepare(`SELECT p.origin, p.revision, m.role, m.content FROM orbit_public_messages p
        JOIN messages m ON m.id = p.message_id AND m.session_id = p.session_id
        WHERE p.share_id = ? AND p.wire_id = ?`).get(share, change.id);
      if (existing) {
        if (existing.origin !== change.source || existing.revision !== null
            || existing.role !== change.role || existing.content !== change.content) throw new SyncConflict();
        db.prepare('UPDATE orbit_public_messages SET revision = ? WHERE share_id = ? AND wire_id = ?')
          .run(next, share, change.id);
      } else {
        if (change.source !== 'web' || change.role !== 'user') throw new SyncConflict();
        const message = insertMessage(active.session_id, 'user', change.content, null, db);
        db.prepare(`INSERT INTO orbit_public_messages (message_id, session_id, wire_id, origin, share_id, revision)
          VALUES (?, ?, ?, 'web', ?, ?)`).run(message.id, active.session_id, change.id, share, next);
      }
    }
    db.prepare('UPDATE orbit_sync_sessions SET cursor = ?, last_success = ? WHERE share_id = ?')
      .run(next, Date.now(), share);
  });
}
