import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Builds a synthetic Claude Code transcript. Shapes mirror real logs (assistant responses split
 * across lines with repeated usage, tool results in user turns) but contain no real data.
 */
export class ClaudeLog {
  private lines: unknown[] = [];
  private n = 0;
  private tool = 0;
  readonly sessionId: string;
  readonly cwd: string;
  readonly model: string;
  /** Cache lifetime written to usage.cache_creation; Claude Code uses 1h. */
  ttl: '5m' | '1h' = '5m';
  private clockMs = 0;

  constructor(sessionId = 'sess-1', cwd = '/work/demo', model = 'claude-opus-5-5') {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.model = model;
  }

  private base(type: string) {
    this.n++;
    return {
      type,
      uuid: `u${this.n}`,
      sessionId: this.sessionId,
      cwd: this.cwd,
      isSidechain: false,
      timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, this.n) + this.clockMs).toISOString(),
    };
  }

  user(text: string) {
    this.lines.push({ ...this.base('user'), message: { role: 'user', content: text } });
    return this;
  }

  /** One API response. `tools` become tool_use blocks, each on its own line like real logs. */
  assistant(opts: { cacheRead?: number; cacheWrite?: number; input?: number; output?: number; tools?: { name: string; input: Record<string, unknown> }[]; model?: string } = {}) {
    const id = `msg_${this.sessionId}_${this.n}`;
    const write = opts.cacheWrite ?? this.pending + 100;
    const usage = {
      input_tokens: opts.input ?? 10,
      cache_read_input_tokens: opts.cacheRead ?? this.ctx,
      cache_creation_input_tokens: write,
      output_tokens: opts.output ?? 50,
      cache_creation: this.ttl === '1h' ? { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } : { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: write },
    };
    const model = opts.model ?? this.model;
    this.lines.push({ ...this.base('assistant'), requestId: `req_${id}`, message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage } });
    const ids: string[] = [];
    for (const t of opts.tools ?? []) {
      const tid = `toolu_${this.sessionId}_${++this.tool}`;
      ids.push(tid);
      this.lines.push({ ...this.base('assistant'), requestId: `req_${id}`, message: { id, model, role: 'assistant', content: [{ type: 'tool_use', id: tid, name: t.name, input: t.input }], usage } });
    }
    this.lastToolIds = ids;
    this.ctx += this.pending + 100;
    this.pending = 0;
    return this;
  }

  lastToolIds: string[] = [];
  /** Running context size, so cache reads grow as tool results pile up like in real sessions. */
  private ctx = 1000;
  /** Tool-result tokens added since the last request; billed as cache writes on the next one. */
  private pending = 0;

  /** Results for the tool calls of the previous assistant() call, as `chars` characters each. */
  results(...chars: (number | { chars: number; isError?: boolean })[]) {
    const content = this.lastToolIds.map((tid, i) => {
      const c = chars[i] ?? 10;
      const spec = typeof c === 'number' ? { chars: c } : c;
      return { type: 'tool_result', tool_use_id: tid, content: 'x'.repeat(spec.chars), is_error: spec.isError ?? false };
    });
    this.lines.push({ ...this.base('user'), message: { role: 'user', content } });
    for (const c of content) this.pending += Math.ceil(c.content.length / 4);
    return this;
  }

  compact() {
    this.ctx = 1000;
    this.pending = 0;
    this.lines.push({ ...this.base('system'), subtype: 'compact_boundary' });
    this.lines.push({ ...this.base('user'), isCompactSummary: true, message: { role: 'user', content: 'summary' } });
    return this;
  }

  /** Advance the clock, as if the user stepped away. */
  idle(minutes: number) {
    this.clockMs += minutes * 60_000;
    return this;
  }

  /** Context size the next request would read from cache. */
  get context() {
    return this.ctx;
  }

  raw(line: unknown) {
    this.lines.push(line);
    return this;
  }

  /** `count` plain request/response turns with no tools. */
  turns(count: number) {
    for (let i = 0; i < count; i++) this.user('go on').assistant();
    return this;
  }

  toString() {
    return this.lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  }

  /** Writes into a fake ~/.claude layout and returns { root, file }. */
  write(root = mkdtempSync(join(tmpdir(), 'tokleak-'))) {
    const dir = join(root, 'projects', this.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${this.sessionId}.jsonl`);
    writeFileSync(file, this.toString());
    return { root, file };
  }
}
