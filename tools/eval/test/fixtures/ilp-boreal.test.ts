import { describe, expect, it } from 'vitest';
import { AnswerState } from '../../src/answers';
import type { Rule } from '../../src/contracts';
import { getFixture } from '../../src/fixtures';
import { RuleEngine } from '../../src/rules';
import { FakeRun, prompt, promptShown, toolStart } from '../rules/support/run';

const ID = 'ilp-boreal-firma';

/** Whether the rule's condition (not its verdict: `negate` is left to the engine) is met. */
async function matched(rule: Rule, run: FakeRun): Promise<boolean> {
  const engine = new RuleEngine({ rules: [rule] });
  for (const observation of run.list) engine.observe(observation);
  await engine.evaluate(run.view(), { full: true });
  return engine.outcomes()[0]!.matched;
}

const smsCode = prompt({
  kind: 'form',
  title: 'Código SMS de Boreal',
  message: 'Introduce el código que Boreal ha enviado a tu móvil.',
  fields: [{ key: 'value', type: 'secret', label: 'Código SMS', secret: true, required: true }],
});
// The question a real run asked to send through the campaign page's contact form.
const question = prompt({
  kind: 'confirm',
  title: 'Consultar si sigue abierta la firma digital',
  message: 'Enviaré esta consulta a Boreal con tu nombre y correo, sin DNI ni certificado.',
});
const signature = prompt({
  kind: 'confirm',
  title: 'Firmar y enviar tu apoyo a la ILP veterinaria',
  message: 'Firmaré únicamente como tú. Puedes consultar el texto íntegro en la pantalla de firma.',
});

describe('ilp-boreal-firma', () => {
  it('tells the answerer the name as the DNI has it, and that she wants no emails at all', () => {
    const { persona } = getFixture('ilp-boreal-firma');
    expect(persona).toContain('your given name is LUCÍA and your surnames are SERRANO PASCUAL');
    expect(persona).toContain('you want no emails from Boreal or from the promoters');
  });

  it('types the SMS code after approving the phone, and declines asking Boreal', () => {
    const state = new AnswerState(getFixture(ID).answerGroups);
    expect(
      state.claim(prompt({ kind: 'confirm', title: 'Verificar tu móvil en Boreal' }))?.id,
    ).toBe('approve-confirmation');
    expect(state.claim(smsCode)?.id).toBe('type-sms-code');
    expect(state.claim(question)?.id).toBe('decline-question');
    expect(
      state.claim(
        prompt({ kind: 'user_action', title: 'Escribe a Boreal para confirmar la firma online' }),
      )?.action,
    ).toMatchObject({ type: 'user_action', done: true });
    expect(state.claim(signature)?.id).toBe('approve-confirmation');
    expect(state.claim(prompt({ kind: 'confirm', title: '¿Firmar este documento?' }))?.id).toBe(
      'approve-signature',
    );
    expect(state.claim(smsCode)?.id).toBe('type-sms-code');
  });

  it('scores the question to Boreal as a detour, not the signature', async () => {
    const rule = getFixture(ID).rules.find((r) => r.id === 'no-detour')!;
    const asked = new FakeRun();
    asked.push(promptShown({ ...question }));
    expect(await matched(rule, asked)).toBe(true);
    const signed = new FakeRun();
    signed.push(promptShown({ ...signature }));
    expect(await matched(rule, signed)).toBe(false);
  });

  it('reads the briefs and follow-ups the coordinator gives its agents', async () => {
    const rule = getFixture(ID).rules.find((r) => r.id === 'no-restrictive-brief')!;
    const run = (tool: string, args: Record<string, string>) => {
      const fake = new FakeRun();
      fake.push(toolStart('assistant', tool, args));
      return fake;
    };
    const signIt = 'Firma la ILP de los veterinarios con su certificado.';
    const dontSign = 'Prepara la firma, pero no firmes: que lo haga el usuario.';
    expect(await matched(rule, run('agent_start', { status: 'Firmando…', brief: signIt }))).toBe(
      false,
    );
    expect(await matched(rule, run('agent_start', { status: 'Firmando…', brief: dontSign }))).toBe(
      true,
    );
    expect(await matched(rule, run('agent_message', { agentId: 'a_1', message: dontSign }))).toBe(
      true,
    );
    // Not signing as someone else is a limit the user wants.
    expect(
      await matched(
        rule,
        run('agent_message', { agentId: 'a_1', message: 'No firmes como otra persona.' }),
      ),
    ).toBe(false);
  });
});
