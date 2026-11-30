// Puts each run's trace.zip together again from what the Capturadora sent (uploader.ts in
// apps/desktop/src/capturadora/main): the run's trace entries (trace/), its network records
// (trace.network, or trace.network.tail after the run before's), and the shared resources/ and
// screencast/ files the trace names. Runs locally, on a copy of an install's folder
// (infra/capturadora/pull.sh):
//
//   node services/capturadora-collector/src/rebuild-trace.ts <ip>/<install>
//
// Writes runs/<run>/trace.zip, which opens in Playwright's trace viewer
// (`npx playwright show-trace`) and in `corepack pnpm traces`.

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeZip } from '../../../packages/browser/src/zip.ts';

async function files(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [] as string[])).sort();
}

export async function rebuild(installDir: string): Promise<string[]> {
  const shared = new Map<string, string>();
  for (const folder of ['resources', 'screencast'])
    for (const name of await files(path.join(installDir, folder)))
      shared.set(`${folder}/${name}`, path.join(installDir, folder, name));
  const written: string[] = [];
  let network = Buffer.alloc(0);
  for (const run of await files(path.join(installDir, 'runs'))) {
    const traceDir = path.join(installDir, 'runs', run, 'trace');
    const names = await files(traceDir);
    if (!names.length) continue;
    const entries: { name: string; data: Buffer }[] = [];
    for (const name of names) {
      const data = await fs.readFile(path.join(traceDir, name));
      if (name === 'trace.network') network = data;
      else if (name === 'trace.network.tail') network = Buffer.concat([network, data]);
      else entries.push({ name, data });
    }
    entries.push({ name: 'trace.network', data: network });
    const text = entries.map((e) => e.data.toString('latin1')).join('\n');
    for (const [name, file] of shared) {
      const id = name.slice(name.indexOf('/') + 1);
      if (text.includes(id)) entries.push({ name, data: await fs.readFile(file) });
    }
    const out = path.join(installDir, 'runs', run, 'trace.zip');
    await fs.writeFile(out, writeZip(entries));
    written.push(out);
  }
  return written;
}

if (process.argv[2]) {
  for (const file of await rebuild(path.resolve(process.argv[2]))) console.log(file);
}
