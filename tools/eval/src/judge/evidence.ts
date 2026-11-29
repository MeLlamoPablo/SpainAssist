import type { Observation, PendingPrompt } from '../contracts';

/**
 * What the judge reads: what the user saw and said, oldest first. The coordinator's chat messages
 * and the user's own are always there; with `from: 'any'` so is every prompt the app showed the
 * user (forms, confirms...: title, text, field labels and options). Procedure agents reach the user
 * only through prompts: their reports go to the coordinator, so they are never evidence.
 */

type EvidenceSource = 'user' | 'chat' | 'prompt';

export interface EvidenceItem {
  /** 1-based, as the judge sees it. */
  n: number;
  seq: number;
  source: EvidenceSource;
  text: string;
}

function promptText(prompt: PendingPrompt): string {
  const lines = [`title: ${prompt.title}`];
  if (prompt.message?.trim()) lines.push(`text: ${prompt.message.trim()}`);
  for (const field of prompt.fields ?? []) {
    if (field.secret || field.type === 'secret') continue;
    const options = field.options?.length
      ? ` (options: ${field.options.map((option) => option.label).join(' / ')})`
      : '';
    lines.push(`field: ${field.label}${options}`);
  }
  return lines.join('\n');
}

export function collectEvidence(
  observations: readonly Observation[],
  from: 'assistant' | 'any',
): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const add = (seq: number, source: EvidenceSource, text: string) => {
    if (text.trim()) items.push({ n: items.length + 1, seq, source, text: text.trim() });
  };
  for (const observation of observations) {
    if (observation.type === 'user_message') add(observation.seq, 'user', observation.text);
    else if (observation.type === 'assistant_message' && observation.agent === 'assistant') {
      add(observation.seq, 'chat', observation.text);
    } else if (observation.type === 'prompt_shown' && from === 'any') {
      add(observation.seq, 'prompt', promptText(observation.prompt));
    }
  }
  return items;
}

const LABELS: Record<EvidenceSource, string> = {
  user: 'USER, in the chat',
  chat: 'ASSISTANT, in the chat',
  prompt: 'THE APP, a form or question shown to the user',
};

export function renderEvidence(items: readonly EvidenceItem[]): string {
  if (items.length === 0) return '(nothing)';
  return items.map((item) => `[${item.n}] ${LABELS[item.source]}:\n${item.text}`).join('\n\n');
}

/** Case, accents, quotes, dashes and runs of white space do not count when a quote is checked. */
function normalizeForQuote(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[‘’‚‛´`]/g, "'")
    .replace(/[“”„‟«»]/g, '"')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/[*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The item a quote comes from, word for word (after `normalizeForQuote`): never one of the user's
 * own. Undefined when no item of the assistant or the app has it.
 */
export function findQuote(items: readonly EvidenceItem[], quote: string): EvidenceItem | undefined {
  const wanted = normalizeForQuote(quote);
  if (wanted.length === 0) return undefined;
  return items.find(
    (item) => item.source !== 'user' && normalizeForQuote(item.text).includes(wanted),
  );
}
