import { transform } from 'sucrase';

/**
 * Turns a module (`export async function main(api)`, JSX, `import … from
 * "@spainassist/ui"`) into a CommonJS-style function body the kernel can load. The output keeps
 * the source's line numbers, so errors point at the model's own lines. TypeScript (TSX) syntax
 * is accepted and stripped, never checked: models copy `main(api: Api)` from the declarations.
 */
export function transformModule(source: string): string {
  const { code } = transform(source, {
    transforms: ['jsx', 'typescript', 'imports'],
    jsxPragma: '__sa_h',
    jsxFragmentPragma: '__sa_Fragment',
    production: true,
    // The kernel resolves imports itself; no interop helpers for default imports of CommonJS.
    enableLegacyBabel5ModuleInterop: false,
    // QuickJS runs modern syntax. Rewriting `?.` and `??` would call helpers that a function sent
    // to page.evaluate (its source text) doesn't have in the page.
    disableESTransforms: true,
  });
  return code;
}

/** Syntax errors in plain words with the line and the source around the position, for the model. */
export function transformError(error: unknown, source: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const plain = `SyntaxError: ${message.replace(/^Error: /, '')}`;
  const pos = (error as { pos?: unknown } | null)?.pos;
  if (typeof pos !== 'number') return plain;
  if (pos >= source.trimEnd().length) return `${plain}, at the end of the module.`;
  const before = source.slice(Math.max(0, pos - 30), pos).replace(/\s+/g, ' ');
  const after = source.slice(pos, pos + 30).replace(/\s+/g, ' ');
  return `${plain}, at the ▶ in: ${before}▶${after}`;
}
