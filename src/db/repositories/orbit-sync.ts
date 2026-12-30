import { randomUUID } from 'node:crypto';
import { getDatabase, type AppDatabase } from '../index';
import type { OrbitSyncRow } from '../schema';
import type { SyncChange, SyncStatus } from '../../shared/orbit';
import { insertMessage } from './messages';

export class SyncConflict extends Error {}

/** 查找当前尚未结束的分享，包括停止待确认和冲突状态，避免同时启用另一份分享。 */
export function selection(db: AppDatabase = getDatabase()): OrbitSyncRow | undefined {
  return db.prepare("SELECT * FROM orbit_sync_sessions WHERE state <> 'closed'").get() as unknown as OrbitSyncRow | undefined;
}

/** 只有明确标为非私密的会话才允许外发。找不到本地会话时也按私密处理。 */
export function isLocalOnly(id: string, db: AppDatabase = getDatabase()): boolean {
  return db.prepare('SELECT orbit_private FROM sessions WHERE id = ?').get(id)?.orbit_private !== 0;
}

/** 预览只统计桌面明确标为公开、且从未绑定过分享的消息，排除普通历史和远端留言。 */
function eligible(id: string, db: AppDatabase) {
  const row = db.prepare(
    "SELECT COUNT(*) AS total FROM orbit_public_messages WHERE session_id = ? AND share_id IS NULL AND origin = 'desktop'",
  ).get(id);
  return Number(row?.total ?? 0);
}

/** 汇总当前会话可预览的条数、已绑定的待发数和最近同步进度，供用户确认分享范围。 */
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

/** 私密化前必须结束该会话的分享。只移除尚未分享的公开标记，保留本地消息正文。 */
export function makePrivate(id: string, db: AppDatabase = getDatabase()): void {
  db.transaction(() => {
    if (selection(db)?.session_id === id) throw new SyncConflict('请先停止同步');
    db.prepare('UPDATE sessions SET orbit_private = 1 WHERE id = ?').run(id);
    db.prepare('DELETE FROM orbit_public_messages WHERE session_id = ? AND share_id IS NULL').run(id);
  });
}

/** 在同一事务中复核预览条数、创建分享并绑定消息，避免预览后新增的内容未经确认就入队。 */
export function selectSession(id: string, device: string, grant: string, count: number, db: AppDatabase = getDatabase()) {
  return db.transaction(() => {
    if (selection(db) || isLocalOnly(id, db) || eligible(id, db) !== count) throw new SyncConflict('请重新核对会话');
    // device 保存本次配对的本地绑定编号，即使两个站点给出相同设备编号也不能共用队列。
    const share = randomUUID();
    db.prepare(`INSERT INTO orbit_sync_sessions (share_id, session_id, device_id, grant_id, state, created_at)
      VALUES (?, ?, ?, ?, 'active', ?)`).run(share, id, device, grant, Date.now());
    db.prepare(`UPDATE orbit_public_messages SET share_id = ?
      WHERE session_id = ? AND share_id IS NULL AND origin = 'desktop'`).run(share, id);
    return share;
  });
}

/** 已关闭的分享不能被迟到的状态更新重新激活。 */
export function changeSelection(share: string, state: OrbitSyncRow['state'], db: AppDatabase = getDatabase()) {
  db.prepare("UPDATE orbit_sync_sessions SET state = ? WHERE share_id = ? AND state <> 'closed'").run(state, share);
}

/** 仅用于托管模式的公开问答和用户主动提交的跨端留言。消息与公开标记一起提交，任一步失败都回滚。 */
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

/** 按入队顺序取当前分享中尚未收到修订号的桌面消息，再次排除私密会话和非对话角色。 */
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

/** 在一个事务内确认待发消息、写入远端留言并推进游标。编号、正文或顺序不符时整页回滚。 */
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
      // 服务端回传本机消息时只补修订号，避免把同一条消息再次插入聊天记录。
      if (existing) {
        if (existing.origin !== change.source || existing.revision !== null
            || existing.role !== change.role || existing.content !== change.content) throw new SyncConflict();
        db.prepare('UPDATE orbit_public_messages SET revision = ? WHERE share_id = ? AND wire_id = ?')
          .run(next, share, change.id);
      } else {
        // 没有本地映射时只能导入远端用户留言，桌面消息必须能匹配到原记录。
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
