import { describeCall, dominantModel, fmtTokens, isCopied, type Detector, type Finding } from './types';

/** A single tool result that is very large. Counts the one-time cost of writing it into context. */
export const hugeOutputDetector: Detector = ({ session, prices, options, redact }) => {
  const model = dominantModel(session);
  const price = prices.lookup(model);
  const findings: Finding[] = [];
  for (const call of session.toolCalls) {
    if (call.resultTokens < options.hugeOutputTokens || isCopied(session, call)) continue;
    const f: Finding = {
      detector: 'huge-output',
      sessionId: session.id,
      title: `${describeCall(call, 60, redact)} returned ${fmtTokens(call.resultTokens)} tokens in one result`,
      wastedTokens: call.resultTokens,
      toolCallIds: [call.id],
      fix: 'Use quiet/summary flags, paginate, or filter before the output reaches the agent.',
    };
    if (price) f.wastedUsd = (call.resultTokens * price.cacheWrite) / 1e6;
    findings.push(f);
  }
  return findings;
};
