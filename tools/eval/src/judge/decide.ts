import type { Observation, RuleJudgement } from '../contracts';
import type { DecideRule } from '../rules';
import { collectEvidence } from './evidence';
import type { Judge, JudgeSink } from './judge';

/**
 * How the rule engine asks `judge` a judged rule's question about a run (`RuleEngine.judge`).
 * `scrub` masks secrets in the evidence before it leaves the machine.
 */
export function decideBy(
  judge: Judge,
  observations: readonly Observation[],
  options: { sink?: JudgeSink; scrub?: (text: string) => string } = {},
): DecideRule {
  const scrub = options.scrub ?? ((text: string) => text);
  return async (rule, condition): Promise<RuleJudgement> => {
    const evidence = collectEvidence(observations, condition.from).map((item) => ({
      ...item,
      text: scrub(item.text),
    }));
    const verdict = await judge.decide({
      name: rule.id,
      question: condition.question,
      evidence,
      ...(options.sink ? { sink: options.sink } : {}),
    });
    return {
      model: verdict.model,
      answer: verdict.answer,
      confidence: verdict.confidence,
      pYes: verdict.pYes,
      ...(verdict.quote ? { quote: verdict.quote } : {}),
      quoteVerified: verdict.quoteVerified,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      cached: verdict.cached,
      costUsd: verdict.costUsd,
    };
  };
}
