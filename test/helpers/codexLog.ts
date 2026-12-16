import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Usage = { input?: number; cached?: number; write?: number; output?: number };

/** Builds a synthetic Codex CLI rollout file. Shapes mirror real logs; contents are made up. */
export class CodexLog {
  private lines: unknown[] = [];
  private n = 0;
  private calls = 0;
  private total = 0;
  lastCallIds: string[] = [];

  constructor(readonly id = 'codex-1', readonly cwd = '/work/demo', model = 'gpt-test') {
    this.line('session_meta', { id, session_id: id, cwd, originator: 'codex_cli', cli_version: '0.0.0' });
    this.turn(model);
  }

  private line(type: string, payload: unknown) {
    this.n++;
    this.lines.push({ timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, this.n)).toISOString(), ordinal: this.n, type, payload });
    return this;
  }

  turn(model: string) {
    return this.line('turn_context', { turn_id: `t${this.n}`, cwd: this.cwd, model });
  }

  /** A shell command through `exec_command` (function_call with JSON arguments). */
  command(cmd: string) {
    const id = `call_${++this.calls}`;
    this.lastCallIds = [id];
    return this.line('response_item', { type: 'function_call', id: `fc_${id}`, name: 'exec_command', arguments: JSON.stringify({ cmd, yield_time_ms: 1000 }), call_id: id });
  }

  /** The `exec` tool: a JS script (custom_tool_call with a raw string input). */
  script(source: string) {
    const id = `call_${++this.calls}`;
    this.lastCallIds = [id];
    return this.line('response_item', { type: 'custom_tool_call', id: `ctc_${id}`, status: 'completed', call_id: id, name: 'exec', input: source });
  }

  /** Output for the last call: `chars` characters, optionally with a non-zero exit code. */
  output(chars: number, exitCode = 0, kind: 'function' | 'custom' = 'function') {
    const id = this.lastCallIds[0]!;
    const body = `{"exit_code":${exitCode}}` + 'x'.repeat(Math.max(0, chars - 15));
    return this.line('response_item', { type: kind === 'custom' ? 'custom_tool_call_output' : 'function_call_output', id: `out_${id}`, call_id: id, output: [{ type: 'input_text', text: body }] });
  }

  /** One model response's usage. `repeat` logs the same count twice, as Codex sometimes does. */
  usage(u: Usage = {}, repeat = false) {
    const last = { input_tokens: u.input ?? 1000, cached_input_tokens: u.cached ?? 0, cache_write_input_tokens: u.write ?? 0, output_tokens: u.output ?? 50, reasoning_output_tokens: 0 };
    this.total += last.input_tokens + last.output_tokens;
    const info = { total_token_usage: { total_tokens: this.total }, last_token_usage: { ...last, total_tokens: last.input_tokens + last.output_tokens }, model_context_window: 400000 };
    this.line('event_msg', { type: 'token_count', info });
    return repeat ? this.line('event_msg', { type: 'token_count', info }) : this;
  }

  compact() {
    return this.line('compacted', { message: '', replacement_history: [] });
  }

  raw(line: string) {
    this.lines.push(line);
    return this;
  }

  toString() {
    return this.lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  }

  /** Writes `<root>/sessions/2026/12/01/rollout-<id>.jsonl` and returns { root, file }. */
  write(root = mkdtempSync(join(tmpdir(), 'tokleak-codex-'))) {
    const dir = join(root, 'sessions', '2026', '12', '01');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-01T10-00-00-${this.id}.jsonl`);
    writeFileSync(file, this.toString());
    return { root, file };
  }
}
