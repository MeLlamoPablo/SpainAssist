/**
 * What Playwright offers on a Page and on a Locator, read from the type file of the installed
 * playwright-core: every member, and for each method the names and types of its options.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export type Kind = 'Page' | 'Locator';
/** Member name -> option name -> the option's type as Playwright writes it. */
type Members = Record<string, Record<string, string>>;
export type Surface = Record<Kind, Members>;

const OPENERS = '{(<[';
const CLOSERS = '})]';

/** Splits `text` at the `separator`s that are outside every bracket. */
function splitOutsideBrackets(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  let previous = '';
  for (const ch of text) {
    if (OPENERS.includes(ch)) depth++;
    // The ">" of an arrow closes nothing.
    if (CLOSERS.includes(ch) || (ch === '>' && previous !== '=')) depth--;
    previous = ch;
    if (ch === separator && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}

/** The text between the bracket at `open` and the bracket that closes it. */
function insideBrackets(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error('Unbalanced brackets in the Playwright types.');
}

function interfaceBody(types: string, name: string): string | undefined {
  const at = types.search(new RegExp(`\\binterface ${name} \\{`));
  return at < 0 ? undefined : insideBrackets(types, types.indexOf('{', at));
}

function properties(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const member of splitOutsideBrackets(body, ';')) {
    const property = /^(\w+)\??:\s*([\s\S]*)$/.exec(member);
    if (property?.[1]) out[property[1]] = (property[2] ?? '').replace(/\s+/g, ' ');
  }
  return out;
}

/** The options of one signature: an inline `options?: { … }` or a named `options?: SomeOptions`. */
function optionsOf(types: string, signature: string): Record<string, string> {
  const inline = /\boptions\??:\s*\{/.exec(signature);
  if (inline) return properties(insideBrackets(signature, inline.index + inline[0].length - 1));
  const named = /\boptions\??:\s*([A-Z]\w+)/.exec(signature);
  const body = named?.[1] ? interfaceBody(types, named[1]) : undefined;
  return body ? properties(body) : {};
}

function membersOf(types: string, name: Kind): Members {
  const body = interfaceBody(types, name);
  if (!body) throw new Error(`The Playwright types have no interface ${name}.`);
  const members: Members = {};
  for (const signature of splitOutsideBrackets(body, ';')) {
    const member = /^([\w$]+)\s*[(<?:]/.exec(signature)?.[1];
    if (!member) continue; // [Symbol.asyncDispose]
    // Overloads share their options.
    members[member] = { ...members[member], ...optionsOf(types, signature) };
  }
  return members;
}

/** The playwright-core that the app's browser (@sa/browser) runs: the one the replay calls. */
const BROWSER_PACKAGE = join(import.meta.dirname, '../../../browser/package.json');

export function playwrightSurface(): Surface {
  const root = dirname(createRequire(BROWSER_PACKAGE).resolve('playwright-core/package.json'));
  const types = readFileSync(join(root, 'types', 'types.d.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  return { Page: membersOf(types, 'Page'), Locator: membersOf(types, 'Locator') };
}
