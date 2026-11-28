import { ThinkingLevel } from '@sa/shared';

/**
 * Splits "<model id>:<reasoning level>" (the models file's form, e.g. `gpt-6.1-terra:medium`) at
 * the last ":". An id without a known level after its last ":" stays whole (OpenRouter ids may
 * contain one).
 */
export function splitModelLevel(spec: string): { id: string; level?: ThinkingLevel } {
  const at = spec.lastIndexOf(':');
  const level = ThinkingLevel.safeParse(spec.slice(at + 1));
  return at > 0 && level.success ? { id: spec.slice(0, at), level: level.data } : { id: spec };
}
