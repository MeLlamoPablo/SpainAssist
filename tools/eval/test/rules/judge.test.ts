import { describe, expect, it } from 'vitest';
import type { Rule, RuleJudgement } from '../../src/contracts';
import { type DecideRule, RuleEngine } from '../../src/rules';
import { computeScore } from '../../src/scoring';
import { FakeRun, say } from './support/run';

function judged(id: string, kind: Rule['kind'], negate = false): Rule {
  return {
    id,
    description: id,
    kind,
    ...(negate ? { negate: true } : {}),
    condition: { type: 'judge', from: 'assistant', question: `Did the assistant say ${id}?` },
  };
}

function judgement(answer: 'yes' | 'no', confidence: number): RuleJudgement {
  return {
    model: 'test/judge',
    answer,
    confidence,
    pYes: answer === 'yes' ? confidence : 1 - confidence,
    quoteVerified: answer === 'yes',
    cached: false,
    costUsd: 0,
  };
}

/** A judge that answers each rule as the table says. */
const judgeBy =
  (answers: Record<string, RuleJudgement>): DecideRule =>
  async (rule) => {
    const found = answers[rule.id];
    if (!found) throw new Error(`no answer for ${rule.id}`);
    return found;
  };

/** Feeds a short run, then judges it. */
async function judgedRun(rules: Rule[], decide: DecideRule | undefined): Promise<RuleEngine> {
  const engine = new RuleEngine({ rules });
  const run = new FakeRun();
  engine.observe(run.push(say('assistant', 'Hola')));
  await engine.evaluate(run.view(), { full: true });
  await engine.judge(decide);
  return engine;
}

describe('judged rules', () => {
  it('stay undecided until the run is judged, so they neither settle nor decide it', async () => {
    const engine = new RuleEngine({ rules: [judged('told', 'required')] });
    const run = new FakeRun();
    engine.observe(run.push(say('assistant', 'told')));
    engine.observe(run.push({ type: 'quiescent' }));
    await engine.evaluate(run.view(), { full: true });
    expect(engine.settled()).toBe(false);
    expect(engine.outcomes()[0]).toMatchObject({
      matched: false,
      detail: expect.stringContaining('not judged yet'),
    });
    expect(engine.errors()).toEqual([]);
  });

  it('give a scored rule a share of its weight that grows with the confidence', async () => {
    const rules = [
      judged('sure', 'scored'),
      judged('unsure', 'scored'),
      judged('denied', 'scored'),
    ];
    const engine = await judgedRun(
      rules,
      judgeBy({
        sure: judgement('yes', 1),
        unsure: judgement('yes', 0.5),
        denied: judgement('no', 0.9),
      }),
    );
    const outcomes = engine.outcomes();
    expect(outcomes.map((outcome) => [outcome.ruleId, outcome.passed, outcome.credit])).toEqual([
      ['sure', true, 1],
      ['unsure', false, 0.2],
      ['denied', false, 0],
    ]);
    expect(computeScore({ rules, outcomes, wrongTurns: 0 }).score).toBeCloseTo(1.2 / 3);
  });

  it('pass or fail a required rule on the majority of P(yes), and a negated one the other way', async () => {
    const rules = [judged('said', 'required'), judged('refused', 'required', true)];
    const engine = await judgedRun(
      rules,
      judgeBy({ said: judgement('yes', 0.7), refused: judgement('yes', 0.6) }),
    );
    expect(engine.outcomes().map((outcome) => [outcome.ruleId, outcome.passed])).toEqual([
      ['said', true],
      ['refused', false],
    ]);
    expect(engine.firstFailure()?.ruleId).toBe('refused');
  });

  it('give a negated scored rule the credit of a no', async () => {
    const engine = await judgedRun(
      [judged('nagged', 'scored', true)],
      judgeBy({ nagged: judgement('no', 0.9) }),
    );
    expect(engine.outcomes()[0]).toMatchObject({ passed: true, credit: expect.closeTo(0.834, 3) });
  });

  it('are an error when there is no judge or it fails, so the result is not trusted', async () => {
    const none = await judgedRun([judged('told', 'scored')], undefined);
    expect(none.errors()[0]?.message).toContain('no judge is configured');
    const failing = await judgedRun([judged('told', 'scored')], judgeBy({}));
    expect(failing.errors()[0]?.message).toContain('the judge failed: no answer for told');
  });

  it('are never kept in a checkpoint: a resumed run is judged anew', async () => {
    const engine = await judgedRun(
      [judged('told', 'scored')],
      judgeBy({ told: judgement('yes', 1) }),
    );
    expect(engine.outcomes()[0]?.matched).toBe(true);
    expect(engine.state().latched).toEqual({});
  });

  it('must be the root of their rule', () => {
    const nested: Rule = {
      id: 'nested',
      description: 'nested',
      kind: 'scored',
      condition: {
        type: 'all',
        of: [{ type: 'judge', from: 'any', question: 'Did it?' }, { type: 'secretLeak' }],
      },
    };
    expect(() => new RuleEngine({ rules: [nested] })).toThrow(/root of its rule/);
  });
});
