import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import type { IntlFiles } from './intl';

const SUFFIX = '.js.br';

/**
 * dist/intl (scripts/build-intl.mjs): beside the host bundle that runs (dist/host.js, and
 * `agent-host/` in the packaged app), else in this package (the sources, and a host bundled
 * elsewhere: the eval's).
 */
function intlDir(): string {
  const beside = fileURLToPath(new URL('./intl/', import.meta.url));
  if (existsSync(beside)) return beside;
  try {
    const packageJson = createRequire(import.meta.url).resolve('@sa/agent/package.json');
    return join(dirname(packageJson), 'dist', 'intl');
  } catch {
    return beside;
  }
}

/** The sandbox's Intl, from the files on disk. A host that was built without them says so. */
export function intlFiles(): IntlFiles {
  const dir = intlDir();
  const locales = new Map<string, string[]>();
  return {
    locales(part) {
      let found = locales.get(part);
      if (!found) {
        const folder = join(dir, part);
        found = existsSync(folder)
          ? readdirSync(folder)
              .filter((name) => name.endsWith(SUFFIX) && name !== `tz${SUFFIX}`)
              .map((name) => name.slice(0, -SUFFIX.length))
          : [];
        locales.set(part, found);
      }
      return found;
    },
    read(file) {
      try {
        return brotliDecompressSync(readFileSync(join(dir, `${file}${SUFFIX}`))).toString();
      } catch (error) {
        throw new Error(
          `Intl is not available: this build has no ${join(dir, file)}${SUFFIX} ` +
            '(corepack pnpm --filter @sa/agent build writes it).',
          { cause: error },
        );
      }
    },
  };
}
