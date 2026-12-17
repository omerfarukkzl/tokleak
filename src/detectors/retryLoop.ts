import { totalTokens } from '../model';
import type { ToolCall } from '../model';
import { commandHead } from '../patterns';
import { describeCall, isCopied, type Detector, type Finding } from './types';

/** Tools that change files: a failure after an edit is a new attempt, not a blind retry. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'str_replace_based_edit_tool']);

/** Same key = the agent retried essentially the same thing. */
export function retryKey(call: ToolCall): string {
  const command = call.input.command;
  if (typeof command === 'string') return `${call.name}:${commandHead(command)}`;
  const stable = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)]))
      : v;
  return `${call.name}:${JSON.stringify(stable(call.input))}`;
}

/**
 * Finds the same call of call failing several times in a row with nothing changed in between:
 * no successful call of that kind and no file edit. Every attempt after the first costs a full
 * request, which re-reads the whole context.
 */
export const retryLoopDetector: Detector = ({ session, prices, options, redact }) => {
  const out: Finding[] = [];
  const runs = new Map<string, typeof session.toolCalls>();

  const flush = (key: string) => {
    const run = runs.get(key);
    runs.delete(key);
    if (!run) return;
    // Parallel calls in one request are a single attempt.
    const requests = new Set(run.map((c) => c.requestIndex));
    if (requests.size < options.retryMinFailures) return;
    requests.delete(run[0]!.requestIndex);
    let tokens = 0;
    let usd: number | undefined = 0;
    for (const i of requests) {
      const r = session.requests[i];
      if (!r || r.duplicate) continue;
      tokens += totalTokens(r.usage);
      const c = prices.cost(r.model, r.usage);
      usd = c === undefined || usd === undefined ? undefined : usd + c;
    }
    if (tokens === 0) return;
    const first = run[0]!;
    const label = describeCall(first, 60, redact);
    const f: Finding = {
      detector: 'retry-loop',
      sessionId: session.id,
      title: `${label} failed ${requests.size + 1}× in a row`,
      wastedTokens: tokens,
      toolCallIds: run.map((c) => c.id),
      fix: 'The same call kept failing unchanged. Read the error before retrying, and put the working command or setup step in CLAUDE.md / AGENTS.md.',
    };
    if (usd !== undefined) f.wastedUsd = usd;
    out.push(f);
  };

  for (const call of session.toolCalls) {
    if (isCopied(session, call)) continue;
    if (EDIT_TOOLS.has(call.name)) {
      for (const key of [...runs.keys()]) flush(key);
      continue;
    }
    const key = retryKey(call);
    if (call.isError) {
      const run = runs.get(key) ?? [];
      run.push(call);
      runs.set(key, run);
    } else flush(key);
  }
  for (const key of [...runs.keys()]) flush(key);
  return out;
};
