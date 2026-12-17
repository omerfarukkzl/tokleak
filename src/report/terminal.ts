import type { Report } from '../analyze';
import { fmtTokens } from '../detectors/types';

export interface TerminalOptions {
  color: boolean;
  top: number;
  /** List individual findings instead of patterns. */
  flat?: boolean;
  redact?: boolean;
}

const codes = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 } as const;
type Style = keyof typeof codes;

export const fmtUsd = (n: number | undefined): string =>
  n === undefined ? '—' : n >= 100 ? `$${n.toFixed(0)}` : n >= 0.01 ? `$${n.toFixed(2)}` : '<$0.01';

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
const padL = (s: string, n: number) => (s.length >= n ? s : ' '.repeat(n - s.length) + s);

export function renderTerminal(report: Report, opts: TerminalOptions): string {
  const c = (style: Style, s: string) => (opts.color ? `\x1b[${codes[style]}m${s}\x1b[0m` : s);
  const t = report.totals;
  const out: string[] = [];

  if (t.sessions === 0) {
    return `${c('bold', 'tokleak')}: no sessions found. Try ${c('cyan', '--all')} or a wider ${c('cyan', '--since')}.\n`;
  }

  const unpriced = t.unpricedSessions ? ` (${t.unpricedSessions} unpriced)` : '';
  const cost = t.costUsd !== undefined ? ` · ~${fmtUsd(t.costUsd)} est.${unpriced}` : '';
  out.push(`${c('bold', 'tokleak')} · ${t.sessions} session${t.sessions === 1 ? '' : 's'} · ${fmtTokens(t.totalTokens)} tokens${cost}`);
  const pct = `${Math.round(t.wasteRatio * 100)}%`;
  const wasteStr =
    t.wastedUsd !== undefined ? `~${fmtUsd(t.wastedUsd)} (${pct})` : `${fmtTokens(t.wastedTokens)} tokens (${pct})`;
  const color: Style = t.wasteRatio >= 0.25 ? 'red' : t.wasteRatio >= 0.1 ? 'yellow' : 'green';
  out.push(`Avoidable: ${c(color, c('bold', wasteStr))}`);
  out.push('');

  if (report.findings.length === 0) {
    out.push(c('green', 'No avoidable context waste found.'));
    return out.join('\n') + '\n';
  }

  const amountOf = (x: { wastedUsd?: number; wastedTokens: number }) =>
    x.wastedUsd !== undefined ? fmtUsd(x.wastedUsd) : `${fmtTokens(x.wastedTokens)} tok`;
  if (opts.flat || report.patterns.length === 0) {
    const shown = report.findings.slice(0, opts.top);
    out.push(c('bold', `Top ${shown.length} of ${report.findings.length} findings`));
    const byId = new Map(report.sessions.map((s) => [s.id, s]));
    shown.forEach((f, i) => {
      const s = byId.get(f.sessionId);
      const label = s ? (opts.redact ? s.id.slice(0, 8) : (s.title ?? s.id.slice(0, 8))) : f.sessionId.slice(0, 8);
      const where = s ? `${label}${s.parentId ? ' (subagent)' : ''}` : f.sessionId.slice(0, 8);
      out.push(`${padL(String(i + 1), 3)}. ${padL(amountOf(f), 7)}  ${c('cyan', pad(f.detector, 11))} ${f.title}`);
      out.push(`     ${' '.repeat(7)}  ${c('dim', `${fmtTokens(f.wastedTokens)} tok · ${where}`)}`);
    });
  } else {
    const shown = report.patterns.slice(0, opts.top);
    const total = report.patterns.reduce((a, p) => a + (p.wastedUsd ?? p.wastedTokens), 0);
    const covered = shown.reduce((a, p) => a + (p.wastedUsd ?? p.wastedTokens), 0);
    const share = total > 0 ? ` · ${Math.round((covered / total) * 100)}% of avoidable` : '';
    out.push(c('bold', `Top ${shown.length} of ${report.patterns.length} patterns`) + c('dim', ` (${report.findings.length} findings${share})`));
    shown.forEach((p, i) => {
      const n = `${p.findings} finding${p.findings === 1 ? '' : 's'} in ${p.sessions} session${p.sessions === 1 ? '' : 's'}`;
      out.push(`${padL(String(i + 1), 3)}. ${padL(amountOf(p), 7)}  ${p.pattern}`);
      out.push(`     ${' '.repeat(7)}  ${c('dim', `${n} · ${p.detectors.join(', ')}`)}`);
    });
    out.push(c('dim', '     Use --flat to list individual findings.'));
  }

  const fixes = new Map<string, number>();
  for (const f of report.findings) fixes.set(f.fix, (fixes.get(f.fix) ?? 0) + (f.wastedUsd ?? f.wastedTokens));
  out.push('');
  out.push(c('bold', 'What to change'));
  for (const [fix] of [...fixes].sort((a, b) => b[1] - a[1]).slice(0, 4)) out.push(`  • ${fix}`);

  out.push('');
  out.push(c('dim', 'Costs are estimates from list prices; tool-output sizes are estimated at ~4 chars/token.'));
  if (t.unpricedSessions) out.push(c('dim', 'Unpriced models are reported in tokens; add prices with --pricing.'));
  return out.join('\n') + '\n';
}
