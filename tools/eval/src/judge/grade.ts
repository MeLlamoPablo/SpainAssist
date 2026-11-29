/**
 * How a judge's verdict becomes a rule's result. The judge answers yes or no with a confidence
 * (0.5 to 1); `pYes` turns that into the probability that the answer is yes.
 *
 * A scored rule gets credit on a log-odds curve that punishes doubt: every doubling of the odds
 * of yes adds {@link CREDIT_PER_DOUBLING}, from {@link CREDIT_AT_EVEN_ODDS} at even odds. So a
 * sure yes earns the whole weight, a coin flip earns a fifth of it, and odds of 1:2 or worse earn
 * nothing:
 *
 * | P(yes) | 0.33 | 0.5 | 0.6 | 0.7 | 0.8 | 0.9 | 0.94 |
 * | credit | 0    | 0.2 | 0.32 | 0.44 | 0.6 | 0.83 | 1  |
 *
 * A required rule (and the yes/no of every judged rule in the report) is a plain majority:
 * yes when P(yes) is above 0.5.
 */

const CREDIT_AT_EVEN_ODDS = 0.2;
const CREDIT_PER_DOUBLING = 0.2;

/** The probability of yes, from an answer and the judge's confidence in it (clamped to 0.5..1). */
export function pYes(answer: 'yes' | 'no', confidence: number): number {
  const sure = Math.min(1, Math.max(0.5, Number.isFinite(confidence) ? confidence : 0.5));
  return answer === 'yes' ? sure : 1 - sure;
}

/** The share (0..1) of a scored rule's weight that a probability of yes earns. */
export function creditFor(p: number): number {
  if (p >= 1) return 1;
  if (p <= 0) return 0;
  const credit = CREDIT_AT_EVEN_ODDS + CREDIT_PER_DOUBLING * Math.log2(p / (1 - p));
  return Math.round(Math.min(1, Math.max(0, credit)) * 1e6) / 1e6;
}

/** Whether a probability of yes counts as yes (a required rule's verdict). */
export function isYes(p: number): boolean {
  return p > 0.5;
}
