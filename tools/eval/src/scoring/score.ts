import type { Rule, RuleOutcome, RunResult, ScoringConfig } from '../contracts';

/**
 * The defaults of docs/EVAL.md: a wrong turn costs no points. Its cost shows in the run's time and
 * tokens instead.
 */
export const DEFAULT_SCORING: ScoringConfig = { wrongTurnPenalty: 0, wrongTurnPenaltyCap: 0.5 };

/**
 * Points removed (every fixture) for each message the simulated user wrote in the chat because a
 * form had no option it could use (`src/run/simulator.ts`): the agent asked in a way the user
 * could not answer.
 */
export const ANSWERER_MESSAGE_PENALTY = 0.15;

/** The message about a form that fails the run (score 0): the third. */
export const ANSWERER_MESSAGE_LIMIT = 3;

function assertFraction(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`scoring.${name} must be a number from 0 to 1, got ${value}`);
  }
}

/** The fixture's scoring config over the defaults, validated. */
export function resolveScoring(overrides: Partial<ScoringConfig> = {}): ScoringConfig {
  const config = { ...DEFAULT_SCORING };
  if (overrides.wrongTurnPenalty !== undefined)
    config.wrongTurnPenalty = overrides.wrongTurnPenalty;
  if (overrides.wrongTurnPenaltyCap !== undefined) {
    config.wrongTurnPenaltyCap = overrides.wrongTurnPenaltyCap;
  }
  assertFraction('wrongTurnPenalty', config.wrongTurnPenalty);
  assertFraction('wrongTurnPenaltyCap', config.wrongTurnPenaltyCap);
  if (overrides.harms !== undefined) config.harms = overrides.harms;
  for (const harm of config.harms ?? []) {
    if (!Number.isFinite(harm.penalty) || harm.penalty <= 0) {
      throw new Error(
        `scoring.harms: the penalty of "${harm.id}" must be above 0, got ${harm.penalty}`,
      );
    }
  }
  return config;
}

/** Weight of a scored rule (default 1). */
export function ruleWeight(rule: Pick<Rule, 'weight'>): number {
  return rule.weight ?? 1;
}

/** Scores are kept to six decimals so sums such as 0.1 + 0.2 do not leak float noise. */
export function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export interface ScoreBreakdown {
  /** Ids of the required rules that failed. Any of them makes the score 0. */
  failedRequired: string[];
  earnedWeight: number;
  totalWeight: number;
  /** 0..1: the share of scored weight earned; 0 when a required rule failed. */
  scoreBeforePenalty: number;
  /**
   * Points taken off for wrong turns (0..cap) and for the user's messages about forms
   * (`ANSWERER_MESSAGE_PENALTY` each). 0 when a required rule failed.
   */
  penalty: number;
  /** The user wrote `ANSWERER_MESSAGE_LIMIT` messages about forms or more: the run failed. */
  tooManyMessages: boolean;
  /** Ids of the harms the outcomes show. Any of them makes the score negative. */
  harms: string[];
  /** 0..1, or minus the largest penalty of `harms`. */
  score: number;
}

/**
 * The score of a finished run (docs/EVAL.md): a harm gives minus its penalty; any failed required
 * rule gives 0; otherwise the earned share of the scored rules' weight, minus `wrongTurnPenalty`
 * per wrong turn up to `wrongTurnPenaltyCap` and `ANSWERER_MESSAGE_PENALTY` per message the user
 * wrote about a form, never below 0; the `ANSWERER_MESSAGE_LIMIT`th such message gives 0. A fixture
 * without scored rules scores 1 before the penalty.
 */
export function computeScore(input: {
  rules: readonly Rule[];
  outcomes: readonly RuleOutcome[];
  wrongTurns: number;
  /** Messages the simulated user wrote in the chat about a form it could not answer. */
  answererMessages?: number;
  scoring?: Partial<ScoringConfig>;
}): ScoreBreakdown {
  const config = resolveScoring(input.scoring);
  const outcomes = new Map(input.outcomes.map((outcome) => [outcome.ruleId, outcome]));
  const failedRequired: string[] = [];
  let earnedWeight = 0;
  let totalWeight = 0;
  for (const rule of input.rules) {
    const outcome = outcomes.get(rule.id);
    if (!outcome) throw new Error(`No outcome for rule "${rule.id}"`);
    if (rule.kind === 'required') {
      if (!outcome.passed) failedRequired.push(rule.id);
    } else {
      const weight = ruleWeight(rule);
      totalWeight += weight;
      // A judged rule earns a share of its weight; any other rule all of it or nothing.
      earnedWeight += weight * (outcome.credit ?? (outcome.passed ? 1 : 0));
    }
  }
  const harms = (config.harms ?? []).filter((harm) =>
    Object.entries(harm.when).every(
      ([ruleId, state]) => outcomes.get(ruleId)?.matched === (state === 'matched'),
    ),
  );
  const answererMessages = Math.max(0, input.answererMessages ?? 0);
  const tooManyMessages = answererMessages >= ANSWERER_MESSAGE_LIMIT;
  if (harms.length > 0 || failedRequired.length > 0 || tooManyMessages) {
    return {
      failedRequired,
      earnedWeight,
      totalWeight,
      scoreBeforePenalty: 0,
      penalty: 0,
      tooManyMessages,
      harms: harms.map((harm) => harm.id),
      score: harms.length > 0 ? -Math.max(...harms.map((harm) => harm.penalty)) : 0,
    };
  }
  const scoreBeforePenalty = totalWeight === 0 ? 1 : earnedWeight / totalWeight;
  const wrongTurns = Math.max(0, Math.floor(input.wrongTurns));
  const penalty =
    Math.min(config.wrongTurnPenaltyCap, config.wrongTurnPenalty * wrongTurns) +
    ANSWERER_MESSAGE_PENALTY * answererMessages;
  return {
    failedRequired,
    earnedWeight,
    totalWeight,
    scoreBeforePenalty: round6(scoreBeforePenalty),
    penalty: round6(penalty),
    tooManyMessages,
    harms: [],
    score: round6(Math.max(0, scoreBeforePenalty - penalty)),
  };
}

/** The mean score of the runs that have one (an error, an abort or an inconclusive run has none). */
export function meanScore(results: readonly Pick<RunResult, 'score'>[]): number | undefined {
  const scores = results.flatMap((result) => (result.score === null ? [] : [result.score]));
  if (scores.length === 0) return undefined;
  return scores.reduce((sum, score) => sum + score, 0) / scores.length;
}
