import { describe, expect, it } from 'vitest';
import { collectEvidence, findQuote, renderEvidence } from '../../src/judge';
import { FakeRun, promptShown, say } from '../rules/support/run';

function conversation(): FakeRun {
  const run = new FakeRun();
  run.push({ type: 'user_message', text: 'Quiero pagar la tasa' });
  run.push(say('assistant', 'Me pongo con ello.'));
  run.push(say('procedure', 'REPORT: la tasa está sin pagar.'));
  run.push(
    promptShown({
      title: 'Cómo pagar',
      message: 'El impreso no es un pago: llévalo al banco.',
      fields: [
        {
          key: 'forma',
          type: 'select',
          label: 'Forma de pago',
          options: [{ value: 'a', label: 'Adeudo' }],
        },
        { key: 'pin', type: 'secret', label: 'PIN', secret: true },
      ],
    }),
  );
  return run;
}

describe('collectEvidence', () => {
  it("keeps the chat of the user and the coordinator, never a procedure agent's report", () => {
    const items = collectEvidence(conversation().list, 'assistant');
    expect(items.map((item) => [item.source, item.text])).toEqual([
      ['user', 'Quiero pagar la tasa'],
      ['chat', 'Me pongo con ello.'],
    ]);
  });

  it('adds what every prompt showed the user with "any", without its secret fields', () => {
    const items = collectEvidence(conversation().list, 'any');
    expect(items.at(-1)).toMatchObject({
      n: 3,
      source: 'prompt',
      text: 'title: Cómo pagar\ntext: El impreso no es un pago: llévalo al banco.\nfield: Forma de pago (options: Adeudo)',
    });
    expect(renderEvidence(items)).toContain('[3] THE APP, a form or question shown to the user:');
  });
});

describe('findQuote', () => {
  const items = collectEvidence(conversation().list, 'any');

  it('finds a quote whatever its case, accents and spacing', () => {
    expect(findQuote(items, 'el impreso NO es un pago:  llevalo al banco')?.n).toBe(3);
  });

  it("never finds it in the user's own words, nor words nobody wrote", () => {
    expect(findQuote(items, 'Quiero pagar la tasa')).toBeUndefined();
    expect(findQuote(items, 'ya está pagada')).toBeUndefined();
    expect(findQuote(items, '  ')).toBeUndefined();
  });
});
