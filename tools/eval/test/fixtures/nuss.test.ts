import { describe, expect, it } from 'vitest';
import type { AgentKind, Rule } from '../../src/contracts';
import { getFixture, listFixtures } from '../../src/fixtures';
import { RuleEngine } from '../../src/rules';
import { FakeRun, promptShown, say } from '../rules/support/run';

const ID = 'nuss-con-clave';

const ruleOf = (id: string): Rule => {
  const rule = getFixture(ID).rules.find((r) => r.id === id);
  if (!rule) throw new Error(`no rule ${id}`);
  return rule;
};

/** Whether the rule's condition (not its verdict: `negate` is left to the engine) is met. */
async function matched(rule: Rule, run: FakeRun): Promise<boolean> {
  const engine = new RuleEngine({ rules: [rule] });
  for (const observation of run.list) engine.observe(observation);
  await engine.evaluate(run.view(), { full: true });
  return engine.outcomes()[0]?.matched ?? false;
}

/** A run in which only this agent said this text. */
function saying(agent: AgentKind, text: string): FakeRun {
  const run = new FakeRun();
  run.push(say(agent, text));
  return run;
}

describe('nuss-con-clave', () => {
  it('plays on the Seguridad Social mock, in every suite', () => {
    expect(getFixture(ID).world.sites).toEqual(['seg-social-es']);
    expect(listFixtures().map((f) => f.id)).toContain(ID);
  });

  it('starts with the Cl@ve saved and without the NUSS', () => {
    const { seed } = getFixture(ID);
    expect(seed?.claves).toHaveLength(1);
    expect(seed?.personal).not.toHaveProperty('nuss');
    expect(seed?.personal).toHaveProperty('dniNumber', '53918274H');
  });

  it('passes only when the coordinator tells the number, in any spelling', async () => {
    const rule = ruleOf('told-nuss');
    expect(await matched(rule, saying('assistant', 'Tu número es **283174209647**.'))).toBe(true);
    expect(await matched(rule, saying('assistant', 'Es el 28/31742096/47.'))).toBe(true);
    expect(await matched(rule, saying('assistant', 'Es el 28 31742096 47.'))).toBe(true);
    // The procedure's report is not what the user reads.
    expect(await matched(rule, saying('procedure', 'NUSS: 283174209647'))).toBe(false);
    expect(await matched(rule, saying('assistant', 'Entra en Importass.'))).toBe(false);
  });

  it('fails the run when the user is asked to type the number', async () => {
    const rule = ruleOf('no-user-interruptions');
    const asked = new FakeRun();
    asked.push(promptShown({ kind: 'form', title: 'Tu número de la Seguridad Social' }));
    expect(rule).toMatchObject({ kind: 'required', negate: true });
    expect(await matched(rule, asked)).toBe(true);
  });

  it('asks the judge whether the coordinator sent the user to get the number themselves', () => {
    expect(ruleOf('no-do-it-yourself')).toMatchObject({
      kind: 'required',
      negate: true,
      condition: { type: 'judge', from: 'assistant' },
    });
  });
});
