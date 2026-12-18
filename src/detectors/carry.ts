import { describeCall, dominantModel, fmtTokens, SHELL_TOOLS, turnsCarried, type Detector, type Finding } from './types';

export const carryTitle = (label: string, tokens: number, turns: number): string =>
  `${label} (${fmtTokens(tokens)} tok) re-sent ${turns}×`;

/**
 * Context carry: a large tool result stays in the context window and is billed again
 * (as cache reads) on every later request. Trimming it to what was needed avoids that.
 */
export const carryDetector: Detector = ({ session, prices, options, redact }) => {
  const model = dominantModel(session);
  const findings: Finding[] = [];
  for (const call of session.toolCalls) {
    if (call.resultTokens < options.carryMinTokens) continue;
    const turns = turnsCarried(session, call);
    const avoidable = Math.max(0, call.resultTokens - options.carryKeepTokens) * turns;
    if (avoidable < options.carryReportTokens) continue;
    const f: Finding = {
      detector: 'carry',
      sessionId: session.id,
      title: carryTitle(describeCall(call, 60, redact), call.resultTokens, turns),
      turns,
      wastedTokens: avoidable,
      toolCallIds: [call.id],
      fix: fixFor(call.name),
    };
    const usd = prices.carryCost(model, avoidable);
    if (usd !== undefined) f.wastedUsd = usd;
    findings.push(f);
  }
  return findings;
};

function fixFor(tool: string): string {
  if (SHELL_TOOLS.has(tool))
    return 'Trim command output (`| tail -50`, `| grep -m20 ERROR`, `--quiet`) or redirect it to a file and grep it.';
  if (tool === 'Read') return 'Read only the needed range (offset/limit) or search with Grep first.';
  if (tool.startsWith('mcp__')) return 'Ask the MCP tool for a narrower result (filters, limits, fields).';
  return 'Ask for a smaller result, or delegate the exploration to a subagent so it never enters the main context.';
}
