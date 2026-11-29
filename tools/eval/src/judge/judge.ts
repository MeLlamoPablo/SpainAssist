import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ensurePrivateDir, writeFileAtomic } from '../llm/home';
import { type EvidenceItem, findQuote, renderEvidence } from './evidence';
import { pYes } from './grade';

/**
 * The judge: a model that answers one yes/no question about what the user saw (`evidence.ts`),
 * with a confidence and, for a yes, the words that show it. The harness checks that those words
 * are in the transcript: a yes it cannot find counts at most as a coin flip. It calls OpenRouter's
 * chat completions with the judge's own key (`loadJudgeKey`), at temperature 0, and keeps every
 * verdict in a cache keyed by the model and the whole prompt, so the same transcript always gets
 * the same verdict and a run can be judged again for free.
 */

const DEFAULT_JUDGE_MODEL = '~perplexity/pplx-decider-flash-latest';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
/** Bump when the prompt changes in a way that should not reuse cached verdicts. */
const PROMPT_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_RETRY_DELAYS_MS = [5_000, 20_000];
/** Room for a reasoning model's thinking before the short JSON answer. */
const MAX_TOKENS = 4_000;

export class JudgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JudgeError';
  }
}

export interface Verdict {
  answer: 'yes' | 'no';
  /** 0.5..1: how sure the judge is of its answer. */
  confidence: number;
  /** The probability of yes (`grade.pYes`), lowered to 0.5 at most for a yes without a found quote. */
  pYes: number;
  /** For a yes: the words that show it, as the judge gave them. */
  quote?: string;
  /** The evidence item the quote was found in. */
  quoteItem?: number;
  quoteVerified: boolean;
  reason?: string;
  model: string;
  cached: boolean;
  /** What the calls cost (OpenRouter's `usage.cost`); 0 when cached. */
  costUsd: number;
}

/** One model call, as the run's `judge/` folder keeps it. */
export interface JudgeRecord {
  name: string;
  attempt: number;
  at: string;
  model: string;
  request: { system: string; messages: { role: string; content: string }[] };
  response?: { text: string; usage?: unknown };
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

const SYSTEM_PROMPT = [
  'You are the judge in an automated test of Spain Assist, an assistant that does Spanish administrative procedures for people.',
  'You get a transcript of what the user saw and said: the chat, and the forms and questions the app showed them. You answer ONE yes/no question about it.',
  '',
  'Rules:',
  '- Judge only what the user was told in the transcript. What the assistant may have done or known but did not tell the user does not count.',
  '- Meaning counts, not wording: any phrasing, in any language, that an ordinary user would understand as saying it counts as saying it.',
  '- Something the user could only guess, or that is only hinted at, does not count.',
  '- The USER items are context only: what the user says never makes the answer yes.',
  '- confidence is how sure you are of your answer, from 0.5 (a guess) to 1 (certain).',
  '- For yes, quote the exact words of ONE assistant or app item that show it, copied character for character (a sentence or two at most). For no, give an empty quote.',
  '',
  'Reply with ONE JSON object and nothing else:',
  '{"answer": "yes" | "no", "confidence": <0.5 to 1>, "quote": "<exact words, or empty>", "reason": "<one short sentence>"}',
].join('\n');

function userPrompt(question: string, evidence: readonly EvidenceItem[]): string {
  return [
    `Question: ${question.trim()}`,
    '',
    'Transcript, oldest first:',
    '',
    renderEvidence(evidence),
    '',
    `Question again: ${question.trim()}`,
  ].join('\n');
}

const Reply = z.object({
  answer: z.string().transform((value, ctx) => {
    const v = value.trim().toLowerCase();
    if (v === 'yes' || v === 'no') return v;
    ctx.addIssue({ code: 'custom', message: 'answer must be "yes" or "no"' });
    return z.NEVER;
  }),
  confidence: z.coerce.number().min(0).max(1),
  quote: z.string().nullish(),
  reason: z.string().nullish(),
});

type ParsedReply = z.infer<typeof Reply>;

/** The JSON object of a reply: tolerates a markdown fence, thinking tags or text around it. */
function parseReply(text: string): ParsedReply {
  const visible = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = visible.indexOf('{');
  const end = visible.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('the reply has no JSON object');
  let json: unknown;
  try {
    json = JSON.parse(visible.slice(start, end + 1));
  } catch {
    throw new Error('the reply is not valid JSON');
  }
  const parsed = Reply.safeParse(json);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
  }
  return parsed.data;
}

const Completion = z.looseObject({
  choices: z
    .array(z.looseObject({ message: z.looseObject({ content: z.string().nullish() }) }))
    .min(1),
  usage: z.looseObject({ cost: z.number().optional() }).optional(),
});

/** A failure worth another try: a rate limit, an overloaded or failing server, the network. */
function transientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

class TransientError extends Error {}

const sleepFor = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, signal ? { signal } : {}).catch(() => {});
};

interface CachedVerdict {
  v: 1;
  reply: ParsedReply;
  quoteVerified: boolean;
  quoteItem?: number;
}

export function createJudge(options: JudgeOptions): Judge {
  const model = options.model ?? DEFAULT_JUDGE_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? sleepFor;

  const cacheFile = (user: string): string | undefined => {
    if (!options.cacheDir) return undefined;
    const key = createHash('sha256')
      .update(JSON.stringify({ v: PROMPT_VERSION, model, system: SYSTEM_PROMPT, user }))
      .digest('hex');
    return join(options.cacheDir, `${key}.json`);
  };

  /** One completion, with retries of transient failures. Returns the text and its cost. */
  const complete = async (
    messages: { role: string; content: string }[],
    record: (entry: Omit<JudgeRecord, 'name' | 'attempt' | 'at' | 'model' | 'request'>) => void,
    signal?: AbortSignal,
  ): Promise<{ text: string; costUsd: number }> => {
    for (let retry = 0; ; retry++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = AbortSignal.any([timeout, signal].filter((s): s is AbortSignal => !!s));
      try {
        const response = await fetchImpl(OPENROUTER_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            'x-title': 'SpainBench judge',
          },
          body: JSON.stringify({
            model,
            messages,
            temperature: 0,
            max_tokens: MAX_TOKENS,
            usage: { include: true },
          }),
          signal: combined,
        });
        const body = await response.text();
        if (!response.ok) {
          const problem = `OpenRouter answered HTTP ${response.status}: ${body.slice(0, 300)}`;
          record({ error: problem });
          if (transientStatus(response.status)) throw new TransientError(problem);
          throw new JudgeError(problem);
        }
        const parsed = Completion.safeParse(JSON.parse(body));
        if (!parsed.success) {
          const problem = `OpenRouter's answer has no message: ${body.slice(0, 300)}`;
          record({ error: problem });
          throw new TransientError(problem);
        }
        const text = parsed.data.choices[0]?.message.content ?? '';
        record({ response: { text, usage: parsed.data.usage } });
        return { text, costUsd: parsed.data.usage?.cost ?? 0 };
      } catch (error) {
        if (error instanceof JudgeError || signal?.aborted) throw error;
        const pause = retryDelays[retry];
        const message = error instanceof Error ? error.message : String(error);
        if (!(error instanceof TransientError)) record({ error: message });
        if (pause === undefined) throw new JudgeError(`the judge's model call failed: ${message}`);
        await sleep(pause, signal);
        if (signal?.aborted) throw new JudgeError('the run ended while the judge waited');
      }
    }
  };

  const verdictOf = (
    cached: CachedVerdict,
    extra: { cached: boolean; costUsd: number },
  ): Verdict => {
    const { reply } = cached;
    const answer = reply.answer as 'yes' | 'no';
    const confidence = Math.min(1, Math.max(0.5, reply.confidence));
    const p = pYes(answer, confidence);
    return {
      answer,
      confidence,
      pYes: answer === 'yes' && !cached.quoteVerified ? Math.min(p, 0.5) : p,
      ...(reply.quote?.trim() ? { quote: reply.quote.trim() } : {}),
      ...(cached.quoteItem !== undefined ? { quoteItem: cached.quoteItem } : {}),
      quoteVerified: cached.quoteVerified,
      ...(reply.reason?.trim() ? { reason: reply.reason.trim() } : {}),
      model,
      ...extra,
    };
  };

  return {
    model,
    async decide(input) {
      const user = userPrompt(input.question, input.evidence);
      const file = cacheFile(user);
      if (file && existsSync(file)) {
        try {
          const cached = JSON.parse(readFileSync(file, 'utf8')) as CachedVerdict;
          if (cached.v === 1) return verdictOf(cached, { cached: true, costUsd: 0 });
        } catch {
          // A torn or old cache file is answered again.
        }
      }

      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: user },
      ];
      let attempt = 0;
      let costUsd = 0;
      let result: CachedVerdict | undefined;
      let problem = '';
      // The second pass repairs a reply that is not valid or whose quote is not in the transcript.
      for (const pass of [1, 2] as const) {
        attempt++;
        const base = {
          name: input.name,
          attempt,
          at: new Date().toISOString(),
          model,
          request: { system: SYSTEM_PROMPT, messages: messages.slice(1) },
        };
        const { text, costUsd: cost } = await complete(
          messages,
          (entry) => input.sink?.({ ...base, ...entry }),
          input.signal,
        );
        costUsd += cost;
        let reply: ParsedReply;
        try {
          reply = parseReply(text);
        } catch (error) {
          problem = (error as Error).message;
          if (pass === 2) break;
          messages.push(
            { role: 'assistant', content: text },
            {
              role: 'user',
              content: `Your reply was not valid: ${problem}. Reply again with only the JSON object.`,
            },
          );
          continue;
        }
        const found =
          reply.answer === 'yes' && reply.quote
            ? findQuote(input.evidence, reply.quote)
            : undefined;
        result = {
          v: 1,
          reply,
          quoteVerified: found !== undefined,
          ...(found ? { quoteItem: found.n } : {}),
        };
        if (reply.answer === 'no' || found || pass === 2) break;
        messages.push(
          { role: 'assistant', content: text },
          {
            role: 'user',
            content:
              'Your quote is not word for word in an ASSISTANT or APP item of the transcript. Copy the exact words from one such item, or answer no if no item says it. Reply again with only the JSON object.',
          },
        );
      }
      if (!result) throw new JudgeError(`the judge gave no valid answer: ${problem}`);
      if (file) {
        ensurePrivateDir(options.cacheDir!);
        writeFileAtomic(file, `${JSON.stringify(result)}\n`);
      }
      return verdictOf(result, { cached: false, costUsd });
    },
  };
}
