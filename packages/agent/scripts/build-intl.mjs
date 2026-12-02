// Writes dist/intl/: what the sandbox's `Intl` is made of (src/codemode/intl.ts), from the
// FormatJS polyfills. QuickJS has no Intl, and a run loads only the parts and the locales its
// module uses, so each is a file of its own, compressed with Brotli:
//
//   <part>.js.br            the polyfill of one part of Intl, bundled into one script
//   <part>/<locale>.js.br   its data for one locale, as the package ships it
//   datetimeformat/tz.js.br the time zones
//   stamp.json              what it was built from: the build does nothing when that is unchanged
//
// build-host.mjs runs it, so every built host has it. The packaged app ships it next to the host
// (apps/desktop/electron-builder.ts).
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';

/** The entry of each part's polyfill: the one that replaces the part whatever the engine has. */
const POLYFILLS = {
  collator: import.meta.resolve('@formatjs/intl-collator/polyfill-force.js'),
  datetimeformat: import.meta.resolve('@formatjs/intl-datetimeformat/polyfill-force.js'),
  displaynames: import.meta.resolve('@formatjs/intl-displaynames/polyfill-force.js'),
  durationformat: import.meta.resolve('@formatjs/intl-durationformat/polyfill-force.js'),
  getcanonicallocales: import.meta.resolve('@formatjs/intl-getcanonicallocales/polyfill-force.js'),
  listformat: import.meta.resolve('@formatjs/intl-listformat/polyfill-force.js'),
  locale: import.meta.resolve('@formatjs/intl-locale/polyfill-force.js'),
  numberformat: import.meta.resolve('@formatjs/intl-numberformat/polyfill-force.js'),
  pluralrules: import.meta.resolve('@formatjs/intl-pluralrules/polyfill-force.js'),
  relativetimeformat: import.meta.resolve('@formatjs/intl-relativetimeformat/polyfill-force.js'),
  segmenter: import.meta.resolve('@formatjs/intl-segmenter/polyfill-force.js'),
  supportedvaluesof: import.meta.resolve('@formatjs/intl-supportedvaluesof/polyfill-force.js'),
};

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'intl');
const stampFile = join(out, 'stamp.json');
// The build writes here, then swaps it in for `out`: test files build at the same time, and one
// build must not delete the files that another writes.
const next = `${out}.${process.pid}`;
const isUpToDate = () => existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp;

const parts = Object.entries(POLYFILLS).map(([part, url]) => {
  const dir = dirname(fileURLToPath(url));
  const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  return { part, dir, version };
});
const stamp = JSON.stringify({
  script: createHash('sha256')
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .digest('hex'),
  versions: Object.fromEntries(parts.map(({ part, version }) => [part, version])),
});

function write(file, source) {
  const path = join(next, `${file}.js.br`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    brotliCompressSync(source, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 9,
        [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    }),
  );
}

if (isUpToDate()) {
  console.log('dist/intl is up to date');
} else {
  rmSync(next, { recursive: true, force: true });
  let locales = 0;
  for (const { part, dir } of parts) {
    const bundle = await build({
      entryPoints: [join(dir, 'polyfill-force.js')],
      bundle: true,
      format: 'iife',
      // QuickJS has no class static blocks.
      target: 'es2020',
      minify: true,
      legalComments: 'none',
      write: false,
      logLevel: 'warning',
    });
    write(part, bundle.outputFiles[0].contents);
    const data = join(dir, 'locale-data');
    if (!existsSync(data)) continue;
    for (const name of readdirSync(data)) {
      if (!name.endsWith('.js')) continue;
      write(`${part}/${name.slice(0, -'.js'.length)}`, readFileSync(join(data, name)));
      locales++;
    }
  }
  const dateTime = parts.find(({ part }) => part === 'datetimeformat').dir;
  write('datetimeformat/tz', readFileSync(join(dateTime, 'add-all-tz.js')));
  writeFileSync(join(next, 'stamp.json'), stamp);
  if (!isUpToDate()) {
    rmSync(out, { recursive: true, force: true });
    try {
      renameSync(next, out);
    } catch (error) {
      // Another build swapped in its own first.
      if (!isUpToDate()) throw error;
    }
  }
  rmSync(next, { recursive: true, force: true });
  console.log(`built dist/intl (${parts.length} parts, ${locales} locale files)`);
}
