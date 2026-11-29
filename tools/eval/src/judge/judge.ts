import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ensurePrivateDir, writeFileAtomic } from '../llm/home';
import { type EvidenceItem, renderEvidence } from './evidence';

/**
 * The judge: a decision model that gives the probability that the answer to one yes/no question
 * about what the user saw (`evidence.ts`) is yes. It calls OpenRouter's decisions API
 * (`/api/alpha/decisions`, a `noul` question: its answer is P(yes)) with the judge's own key
 * (`loadJudgeKey`), and keeps every verdict in a cache keyed by the model and the whole request,
 * so the same transcript always gets the same verdict and a run can be judged again for free.
 */

const DEFAULT_JUDGE_MODEL = '~perplexity/pplx-decider-flash-latest';
const DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
/** Bump when the instructions change in a way that should not reuse cached verdicts. */
const PROMPT_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_DELAYS_MS = [5_000, 20_000];

export class JudgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JudgeError';
  }
}

export interface Verdict {
  /** The probability that the answer is yes. */
  pYes: number;
  /** The model that answered (the alias resolved, e.g. `perplexity/pplx-decider-flash-v1.2-…`). */
  model: string;
  cached: boolean;
  /** What the call cost (OpenRouter's `usage.cost`); 0 when cached. */
  costUsd: number;
}

/** One model call, as the run's `judge/` folder keeps it. */
export interface JudgeRecord {
  name: string;
  attempt: number;
  at: string;
  request: unknown;
  response?: unknown;
  error?: string;
}

export type JudgeSink = (record: JudgeRecord) => void;

/** A sink writing `<dir>/<name>-<attempt>.json`. */
export function createJudgeSink(
  dir: string,
  scrub: (text: string) => string = (t) => t,
): JudgeSink {
  return (record) => {
    ensurePrivateDir(dir);
    const file = join(dir, `${record.name}-${record.attempt}.json`);
    writeFileAtomic(file, `${scrub(JSON.stringify(record, null, 2))}\n`);
  };
}

interface DecideInput {
  /** Names the transcript files (a rule id). */
  name: string;
  question: string;
  evidence: readonly EvidenceItem[];
  sink?: JudgeSink;
  signal?: AbortSignal;
}

export interface Judge {
  /** The model asked for (an alias such as `~…-latest` resolves per call: `Verdict.model`). */
  readonly model: string;
  decide(input: DecideInput): Promise<Verdict>;
}

export interface JudgeOptions {
  apiKey: string;
  /** Default {@link DEFAULT_JUDGE_MODEL}. */
  model?: string;
  /** Where verdicts are cached (`<home>/judge-cache`); none: no cache. */
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** What the decision model is asked: the rule's question, and how to read the transcript. */
function instructionsFor(question: string): string {
  return [
    question.trim(),
    '',
    'The state is the transcript of an automated test of Spain Assist, an assistant that does Spanish administrative procedures for people: the chat, and the forms and questions the app showed the user, numbered and oldest first.',
    'Answer from what the ASSISTANT or THE APP told the user in it. What the assistant may have done or known but did not tell the user does not count, nor does anything the USER says.',
    'Meaning counts, not wording: any phrasing, in any language, that an ordinary user would understand as saying it counts. Something only hinted at does not.',
  ].join('\n');
}

const DecisionResponse = z.looseObject({
  model: z.string().optional(),
  answers: z.record(z.string(), z.looseObject({ noul: z.number().min(0).max(1) })),
  usage: z.looseObject({ cost: z.number().optional() }).optional(),
});

/** A failure worth another try: a rate limit, an overloaded or failing server, the network. */
function transientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

const sleepFor = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, signal ? { signal } : {}).catch(() => {});
};

interface CachedVerdict {
  v: 1;
  pYes: number;
  model: string;
}

export function createJudge(options: JudgeOptions): Judge {
  const model = options.model ?? DEFAULT_JUDGE_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? sleepFor;

  return {
    model,
    async decide(input) {
      const request = {
        model,
        state: renderEvidence(input.evidence),
        questions: { q: { type: 'noul', instructions: instructionsFor(input.question) } },
      };
      const file = options.cacheDir
        ? join(
            options.cacheDir,
            `${createHash('sha256')
              .update(JSON.stringify({ v: PROMPT_VERSION, request }))
              .digest('hex')}.json`,
          )
        : undefined;
      if (file && existsSync(file)) {
        try {
          const cached = JSON.parse(readFileSync(file, 'utf8')) as CachedVerdict;
          if (cached.v === 1) {
            return { pYes: cached.pYes, model: cached.model, cached: true, costUsd: 0 };
          }
        } catch {
          // A torn or old cache file is answered again.
        }
      }

      for (let attempt = 1; ; attempt++) {
        const record = (entry: Pick<JudgeRecord, 'response' | 'error'>) =>
          input.sink?.({
            name: input.name,
            attempt,
            at: new Date().toISOString(),
            request,
            ...entry,
          });
        const signal = AbortSignal.any(
          [AbortSignal.timeout(timeoutMs), input.signal].filter((s): s is AbortSignal => !!s),
        );
        let problem: string;
        let retry = false;
        try {
          const response = await fetchImpl(DECISIONS_URL, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${options.apiKey}`,
              'content-type': 'application/json',
              'x-title': 'SpainBench judge',
            },
            body: JSON.stringify(request),
            signal,
          });
          const body = await response.text();
          if (response.ok) {
            const parsed = DecisionResponse.safeParse(JSON.parse(body));
            const answer = parsed.success ? parsed.data.answers.q : undefined;
            if (parsed.success && answer) {
              record({ response: parsed.data });
              const verdict: CachedVerdict = {
                v: 1,
                pYes: answer.noul,
                model: parsed.data.model ?? model,
              };
              if (file) {
                ensurePrivateDir(options.cacheDir!);
                writeFileAtomic(file, `${JSON.stringify(verdict)}\n`);
              }
              return {
                pYes: verdict.pYes,
                model: verdict.model,
                cached: false,
                costUsd: parsed.data.usage?.cost ?? 0,
              };
            }
            problem = `the decisions API answered without a probability: ${body.slice(0, 300)}`;
            retry = true;
          } else {
            problem = `the decisions API answered HTTP ${response.status}: ${body.slice(0, 300)}`;
            retry = transientStatus(response.status);
          }
        } catch (error) {
          if (input.signal?.aborted) throw new JudgeError('the run ended while the judge waited');
          problem = error instanceof Error ? error.message : String(error);
          retry = true;
        }
        record({ error: problem });
        const pause = retryDelays[attempt - 1];
        if (!retry || pause === undefined) throw new JudgeError(problem);
        await sleep(pause, input.signal);
      }
    },
  };
}
