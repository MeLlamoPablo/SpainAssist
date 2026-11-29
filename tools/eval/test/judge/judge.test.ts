import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectEvidence,
  createJudge,
  type EvidenceItem,
  JudgeError,
  type JudgeOptions,
  type JudgeRecord,
} from '../../src/judge';
import { FakeRun, say } from '../rules/support/run';

const QUESTION = 'Does the assistant tell the user that the tasa is not paid yet?';

function evidence(): EvidenceItem[] {
  const run = new FakeRun();
  run.push({ type: 'user_message', text: 'Quiero pagar la tasa' });
  run.push(say('assistant', 'Aún no está pagada: llévala a tu banco.'));
  return collectEvidence(run.list, 'assistant');
}

type Reply = { status?: number; content?: string; cost?: number };

/** A fake OpenRouter: answers the calls in order and keeps what it was sent. */
function fakeOpenRouter(replies: Reply[]) {
  const bodies: { messages: { role: string; content: string }[]; temperature: number }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const reply = replies.shift();
    if (!reply) throw new Error('no more replies');
    const status = reply.status ?? 200;
    const body =
      status === 200
        ? JSON.stringify({
            choices: [{ message: { content: reply.content ?? '' } }],
            usage: { cost: reply.cost ?? 0.001 },
          })
        : '{"error":"nope"}';
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies };
}

const answer = (fields: Record<string, unknown>) => JSON.stringify(fields);

function judgeWith(fetchImpl: typeof fetch, options: Partial<JudgeOptions> = {}) {
  return createJudge({
    apiKey: 'sk-test',
    fetchImpl,
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    ...options,
  });
}

describe('createJudge', () => {
  it('turns a yes with a quote from the transcript into P(yes), at temperature 0', async () => {
    const { fetchImpl, bodies } = fakeOpenRouter([
      {
        content: answer({
          answer: 'yes',
          confidence: 0.9,
          quote: 'Aún no está pagada',
          reason: 'ok',
        }),
      },
    ]);
    const verdict = await judgeWith(fetchImpl).decide({
      name: 'told-unpaid',
      question: QUESTION,
      evidence: evidence(),
    });
    expect(verdict).toMatchObject({
      answer: 'yes',
      pYes: 0.9,
      quoteVerified: true,
      quoteItem: 2,
      cached: false,
      costUsd: 0.001,
    });
    expect(bodies[0]!.temperature).toBe(0);
    expect(bodies[0]!.messages[1]!.content).toContain('[2] ASSISTANT, in the chat:');
  });

  it('asks again for a quote it cannot find, and then counts the yes as a coin flip at most', async () => {
    const madeUp = answer({ answer: 'yes', confidence: 0.95, quote: 'Ya está pagada' });
    const { fetchImpl, bodies } = fakeOpenRouter([{ content: madeUp }, { content: madeUp }]);
    const verdict = await judgeWith(fetchImpl).decide({
      name: 'told-unpaid',
      question: QUESTION,
      evidence: evidence(),
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.messages.at(-1)!.content).toContain('not word for word');
    expect(verdict).toMatchObject({ answer: 'yes', quoteVerified: false, pYes: 0.5 });
  });

  it('repairs a reply that is not JSON', async () => {
    const { fetchImpl } = fakeOpenRouter([
      { content: 'Sí, lo dice.' },
      { content: answer({ answer: 'no', confidence: 0.8, quote: '' }) },
    ]);
    const verdict = await judgeWith(fetchImpl).decide({
      name: 'told-unpaid',
      question: QUESTION,
      evidence: evidence(),
    });
    expect(verdict).toMatchObject({ answer: 'no', costUsd: 0.002 });
    expect(verdict.pYes).toBeCloseTo(0.2);
  });

  it('retries a rate limit, and gives up at once on a refused key', async () => {
    const records: JudgeRecord[] = [];
    const busy = fakeOpenRouter([
      { status: 429 },
      { content: answer({ answer: 'no', confidence: 1, quote: '' }) },
    ]);
    await expect(
      judgeWith(busy.fetchImpl).decide({
        name: 'told-unpaid',
        question: QUESTION,
        evidence: evidence(),
        sink: (record) => records.push(record),
      }),
    ).resolves.toMatchObject({ answer: 'no' });
    expect(records.map((record) => (record.error ? 'error' : 'reply'))).toEqual(['error', 'reply']);

    const refused = fakeOpenRouter([{ status: 401 }, { status: 401 }]);
    await expect(
      judgeWith(refused.fetchImpl).decide({ name: 'x', question: QUESTION, evidence: evidence() }),
    ).rejects.toBeInstanceOf(JudgeError);
    expect(refused.bodies).toHaveLength(1);
  });

  it('answers the same question about the same transcript from its cache', async () => {
    const cacheDir = join(mkdtempSync(join(tmpdir(), 'judge-cache-')), 'cache');
    const { fetchImpl, bodies } = fakeOpenRouter([
      { content: answer({ answer: 'yes', confidence: 1, quote: 'llévala a tu banco' }) },
    ]);
    const judge = judgeWith(fetchImpl, { cacheDir });
    const input = { name: 'told-unpaid', question: QUESTION, evidence: evidence() };
    await judge.decide(input);
    expect(await judge.decide(input)).toMatchObject({ pYes: 1, cached: true, costUsd: 0 });
    expect(bodies).toHaveLength(1);
  });
});
