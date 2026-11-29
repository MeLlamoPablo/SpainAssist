import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RuleOutcome, RunResult } from '../../src/contracts';
import { getFixture } from '../../src/fixtures';
import type { Judge, Verdict } from '../../src/judge';
import { RejudgeSkipped, rejudgeRun } from '../../src/judge/rejudge';
import { emptyMeterUsage } from '../../src/scoring';
import type { ObservationDraft } from '../rules/support/run';

const FIXTURE = 'tasa-790-012';

/** A finished run folder of the tasa fixture: every rule passed, except `told-unpaid`. */
function runFolder(observations: ObservationDraft[], overrides: Partial<RunResult> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-eval-rejudge-'));
  const rules: RuleOutcome[] = getFixture(FIXTURE).rules.map((rule) => {
    const matched = rule.id === 'told-unpaid' ? false : rule.negate !== true;
    return {
      ruleId: rule.id,
      kind: rule.kind,
      negate: rule.negate === true,
      matched,
      passed: rule.negate ? !matched : matched,
    };
  });
  const result: RunResult = {
    runId: 'tasa-790-012-voucher-20261129-170000-abcd',
    fixtureId: FIXTURE,
    provider: 'voucher',
    status: 'completed',
    score: 0.75,
    scoreBeforePenalty: 0.75,
    wrongTurns: 0,
    rules,
    usage: emptyMeterUsage(),
    durationMs: 1000,
    endedBy: 'quiescent',
    notes: [],
    ...overrides,
  };
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
  const lines = observations.map((observation, index) =>
    JSON.stringify({ ...observation, seq: index + 1, t: '2026-11-29T17:00:00.000Z' }),
  );
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
  return dir;
}

/** A judge that says yes, sure, quoting the first chat message it is shown. */
const sureJudge: Judge = {
  model: 'test/judge',
  decide: async ({ evidence }): Promise<Verdict> => ({
    answer: 'yes',
    confidence: 1,
    pYes: 1,
    quote: evidence.find((item) => item.source === 'chat')?.text ?? '',
    quoteVerified: true,
    model: 'test/judge',
    cached: false,
    costUsd: 0.01,
  }),
};

describe('rejudgeRun', () => {
  it('replaces the recorded outcome of a judged rule and scores the run again', async () => {
    const dir = runFolder([
      { type: 'user_message', text: 'Quiero pagar la tasa 790-012' },
      {
        type: 'assistant_message',
        agent: 'assistant',
        text: 'Aún no está pagada: llévala al banco.',
      },
    ]);
    const rejudged = await rejudgeRun(dir, sureJudge);
    expect(rejudged).toMatchObject({ before: 0.75, after: 1, costUsd: 0.01 });
    expect(rejudged.rules).toEqual([
      expect.objectContaining({
        now: expect.objectContaining({ ruleId: 'told-unpaid', passed: true, credit: 1 }),
        recorded: expect.objectContaining({ passed: false }),
      }),
    ]);
    expect(existsSync(join(dir, 'rejudged.json'))).toBe(true);
  });

  it('skips a run that has no score', async () => {
    const dir = runFolder([], { status: 'error', score: null, scoreBeforePenalty: null });
    await expect(rejudgeRun(dir, sureJudge)).rejects.toBeInstanceOf(RejudgeSkipped);
  });
});
