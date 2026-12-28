import type { ToolResult } from '../tools/types';

/** waiting_user 由系统在 ask_user 期间自动标记，模型不直接设置 */
export type AgentPlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'waiting_user';

export interface AgentPlanItem {
  id: string;
  content: string;
  status: AgentPlanItemStatus;
}

export interface AgentPresenceState {
  online: boolean;
  mood: 'happy' | 'calm' | 'sleepy' | 'thinking';
  activity: 'idle' | 'accompanying' | 'feeding' | 'working';
  /** 羁绊阶段名（不含数值） */
  affectionStage: string;
  currentModel: string;
  tokenUsageToday: number;
}

export type CallState = 'idle' | 'listening' | 'thinking' | 'speaking';

export type AgUiEvent =
  | { type: 'run_started'; runId: string; sessionId: string }
  | { type: 'run_finished'; runId: string }
  | { type: 'run_error'; runId: string; message: string; sessionId?: string; reason?: 'budget_exhausted' | 'awaiting_input' | 'repeated_failure' | 'outcome_unknown' }
  | { type: 'text_delta'; runId: string; delta: string }
  | { type: 'reasoning_delta'; runId: string; delta: string }
  | { type: 'tool_call_start'; runId: string; callId: string; name: string; args: unknown }
  | { type: 'tool_call_end'; runId: string; callId: string; result: ToolResult }
  | { type: 'plan_updated'; runId: string; items: AgentPlanItem[] }
  | { type: 'state_update'; state: AgentPresenceState }
  | { type: 'tts_chunk'; runId: string; audio: ArrayBuffer }
  | { type: 'usage'; runId: string; promptTokens: number; completionTokens: number; cachedTokens?: number }
  | { type: 'call_state'; callId: string; state: CallState }
  | {
      type: 'call_transcript';
      callId: string;
      role: 'user' | 'assistant';
      text: string;
      final: boolean;
    }
  | { type: 'call_error'; callId: string; message: string }
  | { type: 'call_degraded'; callId: string; reason: 'stream_failures'; message: string }
  | {
      type: 'call_audio_chunk';
      callId: string;
      audio: ArrayBuffer;
      seq: number;
      mime: string;
    }
  | { type: 'call_speech_end'; callId: string };

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/** Messages sent to the LLM API (includes tool roles). */
export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface AgentRunRequest {
  sessionId: string;
  userMessage: string;
  options?: {
    modelId?: string;
    style?: 'gentle' | 'default' | 'formal';
    reasoning?: 'auto' | 'on' | 'off';
    activeSkillIds?: string[];
  };
}

export type PermissionDecision = 'allow' | 'deny' | 'confirm';

export type PermissionFlag =
  | 'filesystem:read'
  | 'filesystem:write'
  | 'network'
  | 'mcp'
  | 'automation'
  | 'shell';

export interface PermissionPolicy {
  filesystem: {
    allowedRoots: string[];
    writeAllowed: boolean;
    requireConfirmOnWrite: boolean;
  };
  network: boolean;
  /** Optional additional restriction; network=false always denies, even listed tools. */
  networkToolNames?: readonly string[];
  mcp: boolean;
  automation: {
    allowed: boolean;
    requireConfirm: boolean;
  };
  shell: {
    allowed: boolean;
    requireConfirm: boolean;
  };
}
