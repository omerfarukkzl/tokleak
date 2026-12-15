import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { claudeHome, discoverClaudeSessions, parseClaudeSession, type SessionFile } from './adapters/claude';
import { analyze, DETECTORS } from './analyze';
import type { Session } from './model';
import { DEFAULT_PRICES, PriceBook, type Price } from './pricing';
import { renderTerminal } from './report/terminal';

export const VERSION = '0.1.0';

const HELP = `tokleak ${VERSION}: find out why your coding agent burned tokens

Usage
  npx tokleak [options]

Options
  --all              analyze every project, not just the current directory
  --since <dur>      only sessions active within this window (default 7d; e.g. 24h, 30d)
  --session <file>   analyze one transcript file (repeatable)
  --top <n>          patterns (or findings with --flat) to show (default 10)
  --flat             list individual findings instead of grouping them by pattern
  --detectors <ids>  comma-separated subset of: ${Object.keys(DETECTORS).join(', ')}
  --no-subagents     ignore subagent transcripts
  --json             print the full report as JSON
  --pricing <file>   JSON map of model prefix -> {input, output, cacheRead, cacheWrite} USD/MTok
  --claude-dir <dir> Claude Code config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)
  -v, --version
  -h, --help

Everything runs locally; tokleak never sends data anywhere.
`;

export function parseDuration(s: string): number {
  const m = /^(\d+)\s*(m|h|d|w)$/.exec(s.trim());
  if (!m) throw new Error(`Invalid duration: ${s} (use e.g. 30m, 24h, 7d, 2w)`);
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return Number(m[1]) * unit;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  color: boolean;
}

const defaultIo = (): Io => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  color: process.stdout.isTTY === true && !process.env.NO_COLOR,
});

export async function main(argv = process.argv.slice(2), io: Io = defaultIo()): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      all: { type: 'boolean', default: false },
      since: { type: 'string', default: '7d' },
      session: { type: 'string', multiple: true },
      top: { type: 'string', default: '10' },
      detectors: { type: 'string' },
      'no-subagents': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      flat: { type: 'boolean', default: false },
      pricing: { type: 'string' },
      'claude-dir': { type: 'string' },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    io.out(HELP);
    return 0;
  }
  if (values.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }

  let files: SessionFile[];
  if (values.session?.length) {
    files = values.session.map((file) => ({ file, mtimeMs: 0 }));
  } else {
    const root = values['claude-dir'] ?? claudeHome();
    const opts = { sinceMs: Date.now() - parseDuration(values.since) };
    files = await discoverClaudeSessions(root, values.all ? opts : { ...opts, cwd: io.cwd });
    if (files.length === 0 && !values.all) {
      io.err('No sessions for this directory; showing all projects.\n');
      files = await discoverClaudeSessions(root, opts);
    }
  }
  if (values['no-subagents']) files = files.filter((f) => !f.parentId);

  const sessions: Session[] = await mapLimit(files, 8, (f) => parseClaudeSession(f.file, f.parentId));

  let prices = new PriceBook();
  if (values.pricing) {
    const custom = JSON.parse(await readFile(values.pricing, 'utf8')) as Record<string, Price>;
    prices = new PriceBook({ ...DEFAULT_PRICES, ...custom });
  }

  const report = analyze(sessions, {
    prices,
    ...(values.detectors ? { detectors: values.detectors.split(',').map((s) => s.trim()) } : {}),
  });

  if (values.json) io.out(`${JSON.stringify({ version: VERSION, ...report }, null, 2)}\n`);
  else io.out(renderTerminal(report, { color: io.color, top: Math.max(1, Number(values.top) || 10), flat: values.flat }));
  return 0;
}
