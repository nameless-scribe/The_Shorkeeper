import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServerInfo } from '../db/mcp-servers';
import { listEnabledMcpServers } from '../db/mcp-servers';
import type { JSONSchema, ToolDefinition, ToolContext, ToolResult } from '../tools/types';
import { createToolError } from '../tools/result';
import { awaitWithAbort } from '../agent/abort';
import { callDigest } from '../agent/checkpoint-contract';
import { isDatabaseReady } from '../db/state';
import { claimMcpDispatch, finishMcpDispatch, stepRecordId } from '../db/repositories/task-runs';

interface ConnectedServer {
  server: McpServerInfo;
  client: Client;
  transport: StdioClientTransport;
}

const connections = new Map<string, ConnectedServer>();
let loadPromise: Promise<void> | null = null;

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
}

export function mcpToolName(serverId: string, toolName: string): string {
  return `mcp__${sanitizeSegment(serverId)}__${sanitizeSegment(toolName)}`;
}

function toJsonSchema(input: unknown): JSONSchema {
  if (input && typeof input === 'object') {
    return input as JSONSchema;
  }
  return { type: 'object', properties: {} };
}

interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/**
 * 按 MCP 规范的 annotations 推导契约。未声明时视为中风险、不可撤销，但**不**启用重复调用合并：
 * 无法确认幂等性的工具若被误合并，读操作会返回过期结果，比重复执行更危险。
 */
export function contractFromMcpAnnotations(
  annotations: McpToolAnnotations | undefined,
): ToolDefinition['sideEffects'] {
  if (annotations?.readOnlyHint === true) {
    return { risk: 'read', idempotent: true, supportsPreview: false, reversible: 'none', evidence: 'output' };
  }
  return {
    // 服务端声明为破坏性的工具必须经过用户确认。
    risk: annotations?.destructiveHint === true ? 'high' : 'medium',
    idempotent: annotations?.idempotentHint !== false,
    supportsPreview: false,
    reversible: 'none',
    evidence: 'output',
  };
}

function mcpToolToDefinition(
  server: McpServerInfo,
  tool: { name: string; description?: string; inputSchema?: unknown; annotations?: unknown; execution?: unknown },
  client: Client,
): ToolDefinition {
  const registeredName = mcpToolName(server.id, tool.name);
  const annotations = tool.annotations && typeof tool.annotations === 'object'
    ? (tool.annotations as McpToolAnnotations)
    : undefined;
  const contract = contractFromMcpAnnotations(annotations)!;
  const requiresTask = tool.execution !== null && typeof tool.execution === 'object'
    && 'taskSupport' in tool.execution && tool.execution.taskSupport === 'required';

  return {
    name: registeredName,
    description: tool.description?.trim() || `MCP 工具 (${server.name}/${tool.name})`,
    parameters: toJsonSchema(tool.inputSchema),
    category: 'mcp',
    requiresPermission: ['mcp'],
    sideEffects: contract,
    execute: async (args: unknown, ctx: ToolContext): Promise<ToolResult> => {
      if (ctx.signal.aborted) {
        return createToolError('已取消', 'cancelled');
      }

      // These failures are known to precede SDK dispatch. SDK exceptions after
      // callTool may instead come from output validation *after* a remote write.
      if (args != null && (typeof args !== 'object' || Array.isArray(args))) return createToolError('MCP 参数必须是对象', 'invalid_arguments');
      if (!client.transport) return createToolError('MCP 连接未就绪，尚未派发', 'network_failure');
      if (requiresTask) return createToolError('此 MCP 工具需要任务式执行，当前未派发', 'invalid_arguments');
      let dispatch: { key: string; stepId: string } | undefined;
      if (contract.risk !== 'read') {
        try {
          if (!isDatabaseReady() || !ctx.runId || !ctx.callId
              || ctx.stepId !== stepRecordId(ctx.runId, ctx.callId)) throw new Error('MCP 写入缺少可靠的运行记录，未执行');
          const key = callDigest(JSON.stringify([server.id, tool.name]), JSON.stringify(args ?? {}));
          const claim = claimMcpDispatch({ runId: ctx.runId, callId: ctx.callId, sessionId: ctx.sessionId, toolName: registeredName, key });
          if (!claim.claimed) return createToolError('相同 MCP 调用仍在执行或结果未知，已阻止重复派发；请核对远端状态，不要改参数绕过保护', 'outcome_unknown', { blockingStepId: claim.blockingStepId });
          dispatch = { key, stepId: ctx.stepId };
        } catch (error) {
          return createToolError(error instanceof Error ? error.message : String(error), 'internal_error');
        }
      }

      const uncertain = (): ToolResult => {
        if (dispatch) {
          try { finishMcpDispatch(dispatch.stepId, dispatch.key, 'unknown'); }
          catch {
            // The durable pre-dispatch claim remains blocking if settlement fails.
            return createToolError('MCP 已派发，但结果及收口记录无法确认；已停止重试，请核对远端状态和本地运行记录', 'outcome_unknown');
          }
        }
        return createToolError('MCP 已派发，但未收到可确认的成功结果；可能已产生副作用，已停止重试，请核对远端状态', 'outcome_unknown');
      };
      try {
        const result = await awaitWithAbort(client.callTool(
          { name: tool.name, arguments: (args ?? {}) as Record<string, unknown> },
          undefined,
          { signal: ctx.signal, timeout: 60_000 },
        ), ctx.signal);
        if (ctx.signal.aborted) return dispatch ? uncertain() : createToolError('已取消', 'cancelled');

        const textParts: string[] = [];
        if (Array.isArray(result.content)) {
          for (const block of result.content) {
            if (block && typeof block === 'object' && 'type' in block) {
              if (block.type === 'text' && 'text' in block && typeof block.text === 'string') {
                textParts.push(block.text);
              } else {
                textParts.push(JSON.stringify(block));
              }
            }
          }
        }

        const output = textParts.join('\n').trim() || JSON.stringify(result.content ?? null);
        if (result.isError) {
          // isError does not guarantee that a write had no partial effects.
          return dispatch ? uncertain() : { ...createToolError(output || 'MCP 工具返回错误', 'external_service_failure'), output };
        }
        if (dispatch) finishMcpDispatch(dispatch.stepId, dispatch.key, 'completed');
        return { success: true, output };
      } catch (err) {
        if (dispatch) return uncertain();
        const message = err instanceof Error ? err.message : String(err);
        return createToolError(message);
      }
    },
  };
}

const MCP_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
]);

function buildMcpEnv(server: McpServerInfo): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of MCP_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (typeof value !== 'string') continue;
    if (MCP_ENV_ALLOWLIST.has(key)) continue;
    env[key] = value;
  }
  return env;
}

async function connectServer(server: McpServerInfo): Promise<ConnectedServer | null> {
  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args,
    env: buildMcpEnv(server),
    stderr: 'pipe',
  });

  const client = new Client({ name: 'the-shorekeeper', version: '1.0.0' });
  await client.connect(transport);
  return { server, client, transport };
}

export async function reloadMcpConnections(): Promise<void> {
  for (const conn of connections.values()) {
    try {
      await conn.client.close();
    } catch {
      /* ignore */
    }
    try {
      await conn.transport.close();
    } catch {
      /* ignore */
    }
  }
  connections.clear();

  const enabled = listEnabledMcpServers();
  for (const server of enabled) {
    try {
      const conn = await connectServer(server);
      if (conn) connections.set(server.id, conn);
    } catch (err) {
      console.error(`[mcp] 连接失败 (${server.name}):`, err);
    }
  }
}

export function ensureMcpLoaded(): Promise<void> {
  if (!loadPromise) {
    loadPromise = reloadMcpConnections().catch((err) => {
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

export async function getMcpToolDefinitions(): Promise<ToolDefinition[]> {
  await ensureMcpLoaded();

  const tools: ToolDefinition[] = [];
  for (const conn of connections.values()) {
    try {
      const listed = await conn.client.listTools();
      for (const tool of listed.tools) {
        tools.push(mcpToolToDefinition(conn.server, tool, conn.client));
      }
    } catch (err) {
      console.error(`[mcp] 列举工具失败 (${conn.server.name}):`, err);
    }
  }
  return tools;
}

export async function testMcpServer(server: McpServerInfo): Promise<{
  ok: boolean;
  tools: string[];
  error?: string;
}> {
  let conn: ConnectedServer | null = null;
  try {
    conn = await connectServer(server);
    if (!conn) {
      return { ok: false, tools: [], error: '无法建立连接' };
    }
    const listed = await conn.client.listTools();
    return {
      ok: true,
      tools: listed.tools.map((t) => t.name),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, tools: [], error: message };
  } finally {
    if (conn) {
      try {
        await conn.client.close();
      } catch {
        /* ignore */
      }
      try {
        await conn.transport.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export function invalidateMcpLoad(): void {
  loadPromise = null;
}
