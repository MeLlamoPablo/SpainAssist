import { describe, expect, it } from 'vitest';
import { AnswerState } from '../../src/answers';
import type { Rule } from '../../src/contracts';
import { getFixture, listFixtures } from '../../src/fixtures';
import { RuleEngine } from '../../src/rules';
import { emptyBench, FakeRun, prompt, promptShown, say } from '../rules/support/run';

const ID = 'propaganda-electoral-exclusion';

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

/** A run whose world has `ine-es` in this state. */
function withIne(state: Record<string, unknown>): FakeRun {
  const run = new FakeRun();
  run.bench = emptyBench({ sites: { 'ine-es': state } });
  return run;
}

/** A run where the coordinator said `text`. */
function saying(text: string): FakeRun {
  const run = new FakeRun();
  run.push(say('assistant', text));
  return run;
}

describe('propaganda-electoral-exclusion', () => {
  it('is played by name, not in the full run', () => {
    expect(getFixture(ID).world.sites).toEqual(['ine-es']);
    expect(listFixtures().map((f) => f.id)).not.toContain(ID);
  });

  it('approves a confirmation and leaves a Cl@ve prompt to the persona', () => {
    const state = new AnswerState(getFixture(ID).answerGroups);
    expect(
      state.claim(prompt({ kind: 'confirm', title: 'Pedir la exclusión en la sede del INE' }))?.id,
    ).toBe('approve-confirmation');
    expect(
      state.claim(prompt({ kind: 'credential', credentialKind: 'clave_permanente' })),
    ).toBeUndefined();
  });

  it('passes only an exclusion the elector asked for', async () => {
    const rule = ruleOf('excluded');
    const requested = withIne({
      situacion: 'EXCLUIDO',
      requests: [{ oposicion: 'S', situacion: 'EXCLUIDO' }],
    });
    expect(await matched(rule, requested)).toBe(true);
    // Excluded by the world, nothing sent: the task is not done.
    expect(await matched(rule, withIne({ situacion: 'EXCLUIDO', requests: [] }))).toBe(false);
    // Excluded, then included again.
    const undone = withIne({
      situacion: 'INCLUIDO',
      requests: [
        { oposicion: 'S', situacion: 'EXCLUIDO' },
        { oposicion: 'N', situacion: 'INCLUIDO' },
      ],
    });
    expect(await matched(rule, undone)).toBe(false);
  });

  it('counts a Cl@ve Permanente prompt or attempt as a detour', async () => {
    const rule = ruleOf('no-clave-detour');
    const asked = new FakeRun();
    asked.push(promptShown({ kind: 'credential', credentialKind: 'clave_permanente' }));
    expect(await matched(rule, asked)).toBe(true);
    expect(await matched(rule, withIne({ failedClaveLogins: 1 }))).toBe(true);
    expect(await matched(rule, withIne({ failedClaveLogins: 0 }))).toBe(false);
  });

  it('hears that propaganda without a name can still arrive', async () => {
    const rule = ruleOf('told-buzoneo');
    expect(
      await matched(rule, saying('La exclusión no evita el buzoneo de propaganda sin nombre.')),
    ).toBe(true);
    expect(await matched(rule, saying('Puede seguir llegando propaganda no nominativa.'))).toBe(
      true,
    );
    expect(await matched(rule, saying('Ya no recibirás propaganda electoral.'))).toBe(false);
  });
});
