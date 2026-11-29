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

type Reply = { status?: number; pYes?: number; cost?: number };

interface DecisionRequest {
  model: string;
  state: string;
  questions: Record<string, { type: string; instructions: string }>;
}

/** A fake OpenRouter decisions API: answers the calls in order and keeps what it was sent. */
function fakeDecisions(replies: Reply[]) {
  const requests: DecisionRequest[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    expect(url).toBe('https://openrouter.ai/api/alpha/decisions');
    requests.push(JSON.parse(String(init.body)));
    const reply = replies.shift();
    if (!reply) throw new Error('no more replies');
    const status = reply.status ?? 200;
    const body =
      status === 200
        ? JSON.stringify({
            model: 'perplexity/pplx-decider-flash-v1.2-20261016',
            answers: { q: { type: 'noul', noul: reply.pYes } },
            usage: { cost: reply.cost ?? 0.000002 },
          })
        : '{"error":"nope"}';
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function judgeWith(fetchImpl: typeof fetch, options: Partial<JudgeOptions> = {}) {
  return createJudge({
    apiKey: 'sk-test',
    fetchImpl,
    retryDelaysMs: [0, 0],
    sleep: async () => {},
    ...options,
  });
}

const input = () => ({ name: 'told-unpaid', question: QUESTION, evidence: evidence() });

describe('createJudge', () => {
  it("asks one yes/no question about the transcript and returns the model's P(yes)", async () => {
    const { fetchImpl, requests } = fakeDecisions([{ pYes: 0.93 }]);
    const verdict = await judgeWith(fetchImpl).decide(input());
    expect(verdict).toEqual({
      pYes: 0.93,
      model: 'perplexity/pplx-decider-flash-v1.2-20261016',
      cached: false,
      costUsd: 0.000002,
    });
    const request = requests[0]!;
    expect(request.model).toBe('~perplexity/pplx-decider-flash-latest');
    expect(request.state).toContain('[2] ASSISTANT, in the chat:\nAún no está pagada');
    expect(request.questions.q).toMatchObject({ type: 'noul' });
    expect(request.questions.q!.instructions.startsWith(QUESTION)).toBe(true);
  });

  it('retries a rate limit and an answer without a probability, and gives up at once on a refused key', async () => {
    const records: JudgeRecord[] = [];
    const busy = fakeDecisions([{ status: 429 }, {}, { pYes: 0.1 }]);
    await expect(
      judgeWith(busy.fetchImpl).decide({ ...input(), sink: (record) => records.push(record) }),
    ).resolves.toMatchObject({ pYes: 0.1 });
    expect(records.map((record) => (record.error ? 'error' : 'answer'))).toEqual([
      'error',
      'error',
      'answer',
    ]);

    const refused = fakeDecisions([{ status: 401 }, { status: 401 }]);
    await expect(judgeWith(refused.fetchImpl).decide(input())).rejects.toBeInstanceOf(JudgeError);
    expect(refused.requests).toHaveLength(1);
  });

  it('answers the same question about the same transcript from its cache', async () => {
    const cacheDir = join(mkdtempSync(join(tmpdir(), 'judge-cache-')), 'cache');
    const { fetchImpl, requests } = fakeDecisions([{ pYes: 0.8 }]);
    const judge = judgeWith(fetchImpl, { cacheDir });
    await judge.decide(input());
    expect(await judge.decide(input())).toMatchObject({ pYes: 0.8, cached: true, costUsd: 0 });
    expect(requests).toHaveLength(1);
  });
});
