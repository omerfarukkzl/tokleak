/** Agent-independent view of one coding-agent session. Every adapter produces this. */

export type AgentKind = 'claude-code' | 'codex';

export interface Usage {
  /** Uncached input tokens. */
  input: number;
  output: number;
  cacheRead: number;
  /** All cache writes, both lifetimes. */
  cacheWrite: number;
  /** Part of cacheWrite stored with the 1-hour lifetime (priced higher than 5-minute writes). */
  cacheWrite1h?: number;
}

/** One billed model request (one API round trip). */
export interface ModelRequest {
  index: number;
  /** Provider message id; the same id in two transcripts means the turn was copied (resume/fork). */
  id: string;
  /** Set by analysis when this request already appeared in an earlier transcript. */
  duplicate?: boolean;
  model: string;
  usage: Usage;
  timestamp?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Index of the request whose response asked for this call. Its result enters the next request. */
  requestIndex: number;
  resultChars: number;
  /** Estimated tokens of the tool result as it was placed in the context. */
  resultTokens: number;
  isError: boolean;
}

export interface Session {
  id: string;
  agent: AgentKind;
  file: string;
  project?: string;
  /** Session id of the parent when this is a subagent run. */
  parentId?: string;
  title?: string;
  startedAt?: string;
  endedAt?: string;
  requests: ModelRequest[];
  toolCalls: ToolCall[];
  /** Request indexes at which the context was compacted: earlier content leaves the window. */
  compactions: number[];
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  ...(a.cacheWrite1h || b.cacheWrite1h ? { cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0) } : {}),
});

export const totalTokens = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;

/**
 * Rough token estimate for text when the log has no exact count.
 * ~4 characters per token for English and code with the current Claude and GPT tokenizers.
 */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);
