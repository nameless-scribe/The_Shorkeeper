import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext, ToolDefinition } from '../../tools/types';
import type { ModelEvent } from '../../shared/types';

const state = vi.hoisted(() => ({
  call: vi.fn(), stream: vi.fn(), connected: true, taskRequired: false, ready: true,
  annotations: { readOnlyHint: false, idempotentHint: false } as Record<string, boolean> | undefined,
}));
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({ Client: class {
  get transport() { return state.connected ? {} : undefined; }
  async connect() {}
  async close() {}
  async listTools() { return { tools: [{ name: 'append', annotations: state.annotations, execution: { taskSupport: state.taskRequired ? 'required' : 'forbidden' } }] }; }
  callTool(...args: unknown[]) { return state.call(...args); }
} }));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({ StdioClientTransport: class { async close() {} } }));
vi.mock('../../db/mcp-servers', () => ({ listEnabledMcpServers: () => [{ id: 'test-server', name: 'test', command: 'fake', args: [] }] }));
vi.mock('../../db/state', () => ({ isDatabaseReady: () => state.ready }));
vi.mock('../../models/stream-chat', () => ({ streamChat: (...args: unknown[]) => state.stream(...args) }));
vi.mock('../../models/config', () => ({ loadModelRuntimeConfig: () => ({ apiKey: 'test', baseUrl: 'https://example.test', model: 'fake', protocol: 'openai' }) }));

import { closeDatabase, initDatabase } from '../../db';
import { createTaskRun, startTaskRunStep, markInterruptedRuns } from '../../db/repositories/task-runs';
import { getMcpToolDefinitions, reloadMcpConnections } from '../client';
import * as taskRuns from '../../db/repositories/task-runs';
import { runAgentLoop } from '../../agent/loop';
import { ToolRegistry } from '../../tools/registry';

async function* modelEvents(events: ModelEvent[]) { yield* events; }

describe('MCP dispatch uncertainty', () => {
  let directory: string;
  let dbPath: string;
  let tool: ToolDefinition;
  let sequence: number;
  let previousWorkspace: string | undefined;
  function context(): ToolContext {
    const runId = `run-${++sequence}`;
    const sessionId = `session-${sequence}`;
    createTaskRun({ id: runId, sessionId });
    startTaskRunStep({ runId, callId: 'call', toolName: tool.name });
    return { sessionId, runId, callId: 'call', stepId: `${runId}:call`, workspaceRoot: directory, signal: new AbortController().signal };
  }
  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-mcp-dispatch-'));
    dbPath = path.join(directory, 'test.db');
    sequence = 0;
    state.ready = true; state.connected = true; state.taskRequired = false;
    state.annotations = { readOnlyHint: false, idempotentHint: false };
    state.call.mockReset();
    state.stream.mockReset();
    state.call.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    await initDatabase(dbPath);
    previousWorkspace = process.env.SHOREKEEPER_WORKSPACE_DIR;
    process.env.SHOREKEEPER_WORKSPACE_DIR = directory;
    await reloadMcpConnections();
    [tool] = await getMcpToolDefinitions();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    if (previousWorkspace === undefined) delete process.env.SHOREKEEPER_WORKSPACE_DIR;
    else process.env.SHOREKEEPER_WORKSPACE_DIR = previousWorkspace;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reports a write followed by the SDK timeout as outcome_unknown', async () => {
    let writes = 0;
    state.call.mockImplementation(async () => { writes++; throw new Error('MCP request timed out'); });
    expect(await tool.execute({ content: 'one' }, context())).toMatchObject({ success: false, errorCategory: 'outcome_unknown' });
    expect(writes).toBe(1);
  });

  it('blocks the same uncertain write across a new session and database reopen, even with reordered keys', async () => {
    let writes = 0;
    state.call.mockImplementationOnce(async () => { writes++; throw new Error('connection closed'); })
      .mockImplementation(async () => { writes++; return { content: [] }; });
    await tool.execute({ to: 'test', payload: { a: 1, b: 2 } }, context());
    closeDatabase();
    await initDatabase(dbPath);
    markInterruptedRuns();
    expect(await tool.execute({ payload: { b: 2, a: 1 }, to: 'test' }, context())).toMatchObject({ success: false, errorCategory: 'outcome_unknown' });
    expect(writes).toBe(1);
  });

  it('does not dispatch a write when the run step cannot be durably bound', async () => {
    const ctx = context();
    state.ready = false;
    expect((await tool.execute({}, ctx)).success).toBe(false);
    state.ready = true;
    expect((await tool.execute({}, { ...ctx, callId: 'missing', stepId: `${ctx.runId}:missing` })).success).toBe(false);
    expect(state.call).not.toHaveBeenCalled();
  });

  it('keeps read-only timeouts retryable and does not cache successful reads', async () => {
    state.annotations = { readOnlyHint: true };
    [tool] = await getMcpToolDefinitions();
    state.call.mockRejectedValueOnce(new Error('MCP request timed out'));
    expect(await tool.execute({}, context())).toMatchObject({ success: false, errorCategory: 'timeout' });
    expect((await tool.execute({}, context())).success).toBe(true);
    expect((await tool.execute({}, context())).success).toBe(true);
    expect(state.call).toHaveBeenCalledTimes(3);
  });

  it('keeps known pre-dispatch failures retryable without contacting the server', async () => {
    state.connected = false;
    expect((await tool.execute({}, context())).success).toBe(false);
    state.connected = true; state.taskRequired = true;
    [tool] = await getMcpToolDefinitions();
    expect((await tool.execute({}, context())).success).toBe(false);
    state.taskRequired = false;
    [tool] = await getMcpToolDefinitions();
    expect((await tool.execute([], context())).success).toBe(false);
    expect(state.call).not.toHaveBeenCalled();
    expect((await tool.execute({}, context())).success).toBe(true);
    expect(state.call).toHaveBeenCalledOnce();
  });

  it.each(['output-validation', 'server-error', 'no-annotations'])('holds uncertain writes after %s', async (mode) => {
    if (mode === 'no-annotations') { state.annotations = undefined; [tool] = await getMcpToolDefinitions(); }
    if (mode === 'server-error') state.call.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'partial write' }] });
    else state.call.mockRejectedValue(Object.assign(new Error('Structured content does not match output schema'), { code: -32602 }));
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    expect(state.call).toHaveBeenCalledOnce();
  });

  it('blocks a concurrent duplicate but allows a fresh invocation after confirmed success', async () => {
    let finish!: (value: { content: [] }) => void;
    state.call.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = tool.execute({}, context());
    try {
      expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
      expect(state.call).toHaveBeenCalledOnce();
    } finally { finish({ content: [] }); await first; }
    expect((await tool.execute({}, context())).success).toBe(true);
    expect(state.call).toHaveBeenCalledTimes(2);
  });

  it('does not dispatch when claim persistence fails and retains a claim when settlement fails', async () => {
    const claim = vi.spyOn(taskRuns, 'claimMcpDispatch').mockImplementationOnce(() => { throw new Error('disk failure'); });
    expect((await tool.execute({}, context())).success).toBe(false);
    expect(state.call).not.toHaveBeenCalled();
    claim.mockRestore();
    const finish = vi.spyOn(taskRuns, 'finishMcpDispatch').mockImplementation(() => { throw new Error('disk failure'); });
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    finish.mockRestore();
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    expect(state.call).toHaveBeenCalledOnce();
  });

  it('rejects pre-dispatch cancellation without creating a dispatch lock', async () => {
    const ctx = context();
    const controller = new AbortController(); controller.abort();
    expect(await tool.execute({}, { ...ctx, signal: controller.signal })).toMatchObject({ errorCategory: 'cancelled' });
    expect(taskRuns.getMcpDispatch(ctx.stepId!)?.mcp_dispatch_state).toBeNull();
    expect(state.call).not.toHaveBeenCalled();
  });

  it('ignores a late success after cancellation and preserves the unknown lock', async () => {
    let finish!: (value: { content: [] }) => void;
    state.call.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const ctx = { ...context(), signal: controller.signal };
    const pending = tool.execute({}, ctx);
    controller.abort();
    expect(await pending).toMatchObject({ errorCategory: 'outcome_unknown' });
    finish({ content: [] });
    await Promise.resolve();
    expect(taskRuns.getMcpDispatch(ctx.stepId!)?.mcp_dispatch_state).toBe('unknown');
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    expect(state.call).toHaveBeenCalledOnce();
  });

  it.each(['sdk', 'outer'] as const)('stops the real agent loop after the %s timeout and prevents a later run from replaying', async (timeout) => {
    let lateSuccess: ((value: { content: [] }) => void) | undefined;
    if (timeout === 'sdk') state.call.mockRejectedValueOnce(new Error('MCP request timed out'));
    else state.call.mockImplementationOnce(() => new Promise((resolve) => { lateSuccess = resolve; }));
    state.stream.mockReturnValueOnce(modelEvents([{ type: 'round_complete', content: null, toolCalls: ['c1', 'c2'].map((id) => ({
      id, type: 'function' as const, function: { name: tool.name, arguments: '{}' },
    })) }])).mockReturnValueOnce(modelEvents([{ type: 'round_complete', content: '待核对', toolCalls: [] }]));
    const ctx = context();
    const registry = new ToolRegistry(); registry.register(tool);
    const events = [];
    for await (const event of runAgentLoop({
      sessionId: ctx.sessionId, runId: ctx.runId!, registry, messages: [{ role: 'user', content: 'append' }],
      toolTimeoutMs: timeout === 'outer' ? 20 : 1000,
      policy: { filesystem: { allowedRoots: [directory], writeAllowed: false, requireConfirmOnWrite: true }, network: false,
        mcp: true, automation: { allowed: false, requireConfirm: true }, shell: { allowed: false, requireConfirm: true } },
    })) {
      events.push(event);
      if (event.type === 'tool_call_start') startTaskRunStep({ runId: ctx.runId!, callId: event.callId, toolName: event.name });
      if (event.type === 'tool_call_end') taskRuns.endTaskRunStep(ctx.runId!, event.callId, {
        status: event.result.success ? 'succeeded' : 'failed', errorCategory: event.result.errorCategory,
      });
    }
    lateSuccess?.({ content: [] });
    await Promise.resolve();
    expect(events.filter((event) => event.type === 'tool_call_start')).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: 'run_error', reason: 'outcome_unknown' }));
    expect(await tool.execute({}, context())).toMatchObject({ errorCategory: 'outcome_unknown' });
    expect(state.call).toHaveBeenCalledOnce();
  });
});
