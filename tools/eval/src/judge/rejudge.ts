import { join } from 'node:path';
import type { RuleOutcome, RunResult } from '../contracts';
import { findFixture } from '../fixtures';
import { writeFileAtomic } from '../llm/home';
import { RuleEngine } from '../rules';
import { readEvents, readRunResult, runPaths } from '../run/results';
import { computeScore } from '../scoring';
import { decideBy } from './decide';
import { createJudgeSink, type Judge } from './judge';

/**
 * Judges a finished run again with the fixture's judged rules as they are now: what the judge
 * would have said, and the score the run would have had. The other rules keep the outcomes the run
 * recorded. It writes `rejudged.json` and the judge's calls (`judge/`) into the run folder and
 * leaves `result.json` as it is. A run whose rules no longer match the fixture's is skipped.
 */

export interface Rejudged {
  runId: string;
  fixtureId: string;
  judgeModel: string;
  /** The recorded score; null for a run without one. */
  before: number | null;
  after: number;
  /** The outcomes of the judged rules, with the outcome the run recorded for the same rule id. */
  rules: { now: RuleOutcome; recorded?: RuleOutcome }[];
  costUsd: number;
}

export class RejudgeSkipped extends Error {}

export async function rejudgeRun(dir: string, judge: Judge): Promise<Rejudged> {
  const result: RunResult = readRunResult(dir);
  if (result.status !== 'completed' && result.status !== 'failed_required') {
    throw new RejudgeSkipped(`${result.runId} has no score (${result.status})`);
  }
  const fixture = findFixture(result.fixtureId);
  if (!fixture) throw new RejudgeSkipped(`${result.runId}: no fixture ${result.fixtureId} now`);
  const judged = fixture.rules.filter((rule) => rule.condition.type === 'judge');
  if (judged.length === 0) {
    throw new RejudgeSkipped(`${result.runId}: ${fixture.id} has no judged rules`);
  }
  const recorded = new Map(result.rules.map((outcome) => [outcome.ruleId, outcome]));
  const missing = fixture.rules.filter(
    (rule) => rule.condition.type !== 'judge' && !recorded.has(rule.id),
  );
  if (missing.length > 0) {
    throw new RejudgeSkipped(
      `${result.runId}: the run has no outcome for ${missing.map((rule) => rule.id).join(', ')}`,
    );
  }

  const paths = runPaths(dir);
  const { observations } = readEvents(paths.events);
  const engine = new RuleEngine({ rules: judged });
  for (const observation of observations) engine.observe(observation);
  await engine.judge(decideBy(judge, observations, { sink: createJudgeSink(join(dir, 'judge')) }));
  const errors = engine.errors();
  if (errors.length > 0) {
    throw new Error(`${result.runId}: ${errors.map((error) => error.message).join('; ')}`);
  }
  const now = new Map(engine.outcomes().map((outcome) => [outcome.ruleId, outcome]));
  const outcomes = fixture.rules.map((rule) => now.get(rule.id) ?? recorded.get(rule.id)!);
  const { score } = computeScore({
    rules: fixture.rules,
    outcomes,
    wrongTurns: result.wrongTurns,
    ...(result.answererMessages ? { answererMessages: result.answererMessages } : {}),
    ...(fixture.scoring ? { scoring: fixture.scoring } : {}),
  });
  const rules = [...now.values()].map((outcome) => {
    const before = recorded.get(outcome.ruleId);
    return { now: outcome, ...(before ? { recorded: before } : {}) };
  });
  const rejudged: Rejudged = {
    runId: result.runId,
    fixtureId: result.fixtureId,
    judgeModel: judge.model,
    before: result.score,
    after: score,
    rules,
    costUsd: rules.reduce((sum, rule) => sum + (rule.now.judge?.costUsd ?? 0), 0),
  };
  writeFileAtomic(join(dir, 'rejudged.json'), `${JSON.stringify(rejudged, null, 2)}\n`);
  return rejudged;
}
