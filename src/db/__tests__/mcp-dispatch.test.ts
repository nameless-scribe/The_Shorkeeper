import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../index';
import { openNativeDatabase } from '../native-adapter';
import { runMigrations } from '../migrate';
import { claimMcpDispatch, createTaskRun, finishMcpDispatch, getMcpDispatch, getTaskRunStep, markInterruptedRuns, startTaskRunStep } from '../repositories/task-runs';

interface TestDatabase extends AppDatabase { close(): void; supportsFts5(tokenizer?: 'unicode61' | 'trigram'): boolean }
const adapters = [
  { name: 'sql.js', open: (file: string) => openDatabase(file) },
  { name: 'native', open: async (file: string) => openNativeDatabase(file, { allowExisting: true }) },
] as const;
const key = 'a'.repeat(64);
for (const adapter of adapters) {
  describe(`MCP dispatch ledger (${adapter.name})`, () => {
    let directory: string;
    let db: TestDatabase | undefined;
    afterEach(() => { db?.close(); db = undefined; if (directory) fs.rmSync(directory, { recursive: true, force: true }); });
    async function open() {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), `sk-mcp-ledger-${adapter.name}-`));
      db = await adapter.open(path.join(directory, 'test.db'));
      return db;
    }
    function binding(database: TestDatabase, id = 'r1') {
      createTaskRun({ id, sessionId: id }, database);
      startTaskRunStep({ runId: id, callId: 'c', toolName: 'mcp__test__append' }, database);
      return { runId: id, callId: 'c', sessionId: id, toolName: 'mcp__test__append', key };
    }

    it('blocks concurrent and restarted claims across sessions, preserving unknown against late success', async () => {
      const database = await open();
      expect(claimMcpDispatch(binding(database), database)).toEqual({ claimed: true });
      const next = binding(database, 'r2');
      expect(claimMcpDispatch(next, database)).toEqual({ claimed: false, blockingStepId: 'r1:c' });
      database.close(); db = undefined;
      db = await adapter.open(path.join(directory, 'test.db'));
      markInterruptedRuns(100, db);
      expect(getMcpDispatch('r1:c', db)?.mcp_dispatch_state).toBe('unknown');
      expect(getTaskRunStep('r1:c', db)).toMatchObject({ status: 'interrupted', errorCategory: 'outcome_unknown' });
      expect(() => finishMcpDispatch('r1:c', key, 'completed', db)).toThrow('收口');
      expect(claimMcpDispatch(binding(db, 'r3'), db)).toEqual({ claimed: false, blockingStepId: 'r1:c' });
      expect(claimMcpDispatch({ ...binding(db, 'r4'), key: 'b'.repeat(64) }, db)).toEqual({ claimed: true });
    });

    it('allows a new confirmed-success invocation but never reuses the same step', async () => {
      const database = await open();
      const first = binding(database);
      claimMcpDispatch(first, database);
      finishMcpDispatch('r1:c', key, 'completed', database);
      expect(() => claimMcpDispatch(first, database)).toThrow('调用 ID');
      expect(claimMcpDispatch(binding(database, 'r2'), database)).toEqual({ claimed: true });
    });

    it('rejects forged bindings without acquiring a lock', async () => {
      const database = await open();
      const first = binding(database);
      for (const patch of [{ callId: 'missing' }, { sessionId: 'other' }, { toolName: 'other' }, { key: 'not-a-hash' }]) {
        expect(() => claimMcpDispatch({ ...first, ...patch }, database)).toThrow();
      }
      expect(getMcpDispatch('r1:c', database)?.mcp_dispatch_state).toBeNull();
    });

    it('upgrades old steps without changing their results and records the migration once', async () => {
      const database = await open();
      binding(database);
      // Recreate the exact pre-0034 step shape, keeping the old row and the rest
      // of the schema. Only this temporary database is altered.
      database.exec(`DROP INDEX idx_task_run_steps_mcp_unsettled;
        ALTER TABLE task_run_steps DROP COLUMN mcp_dispatch_state;
        ALTER TABLE task_run_steps DROP COLUMN mcp_dispatch_key;
        DELETE FROM schema_migrations WHERE name = '0034_mcp_dispatch_guard.sql';`);
      expect(runMigrations(database)).toContain('0034_mcp_dispatch_guard.sql');
      expect(runMigrations(database)).toEqual([]);
      expect(getTaskRunStep('r1:c', database)).toMatchObject({ toolName: 'mcp__test__append', status: 'running' });
      expect(getMcpDispatch('r1:c', database)).toMatchObject({ mcp_dispatch_key: null, mcp_dispatch_state: null });
      expect(claimMcpDispatch({ runId: 'r1', callId: 'c', sessionId: 'r1', toolName: 'mcp__test__append', key }, database)).toEqual({ claimed: true });
    });
  });
}
