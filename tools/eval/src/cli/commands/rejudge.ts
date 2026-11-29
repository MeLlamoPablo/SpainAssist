/** `eval rejudge <runDir|runId>...`: the judged rules of finished runs, decided again. */
import { join } from 'node:path';
import { createJudge } from '../../judge';
import { type Rejudged, RejudgeSkipped, rejudgeRun } from '../../judge/rejudge';
import { evalHome, loadJudgeKey } from '../../llm';
import { flag, parseCommandArgs, stringOption, UsageError } from '../args';
import type { CliDeps } from '../deps';
import { EXIT_FAILED, EXIT_OK, messageOf } from '../exit';
import { isDirectory, resolveRunDir, resolveRunsRoot } from '../paths';
import { REJUDGE_SPEC } from '../specs';

const percent = (score: number | null) =>
  score === null ? '-' : `${(Math.round(score * 1000) / 10).toFixed(1)}%`;

/** One run in a few lines: the score before and after, then each judged rule's verdict. */
export function describeRejudged(rejudged: Rejudged): string {
  const verdicts = rejudged.rules.map(({ now, recorded }) => {
    const judge = now.judge;
    const was = recorded ? (recorded.passed ? 'was pass' : 'was fail') : 'new';
    const verdict = judge ? `${judge.answer} ${judge.confidence.toFixed(2)}` : 'not judged';
    const credit = now.credit !== undefined ? `, credit ${now.credit.toFixed(2)}` : '';
    return `  ${now.ruleId}: ${verdict}${credit} (${was})`;
  });
  return [
    `${rejudged.runId}: ${percent(rejudged.before)} -> ${percent(rejudged.after)}`,
    ...verdicts,
  ].join('\n');
}

export async function rejudgeCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommandArgs(REJUDGE_SPEC, args, {
    min: 1,
    max: Number.POSITIVE_INFINITY,
    names: '<runDir|runId>',
  });
  const json = flag(parsed, 'json');
  const runsRoot = resolveRunsRoot(stringOption(parsed, 'runs-root'), deps.cwd, deps.env);
  const dirs = parsed.positionals.map((argument) => {
    const dir = resolveRunDir(argument, { cwd: deps.cwd, runsRoot });
    if (!isDirectory(dir)) throw new UsageError(`No run folder at ${dir}.`, 'rejudge');
    return dir;
  });
  const home = evalHome(deps.env);
  const model = stringOption(parsed, 'judge-model');
  const judge = createJudge({
    apiKey: loadJudgeKey({ home, env: deps.env }),
    ...(model ? { model } : {}),
    cacheDir: join(home, 'judge-cache'),
  });

  const done: Rejudged[] = [];
  let failed = 0;
  for (const dir of dirs) {
    try {
      const rejudged = await rejudgeRun(dir, judge);
      done.push(rejudged);
      if (!json) deps.stdout(`${describeRejudged(rejudged)}\n`);
    } catch (error) {
      if (error instanceof RejudgeSkipped) {
        deps.stderr(`skipped: ${error.message}\n`);
        continue;
      }
      failed++;
      deps.stderr(`error: ${messageOf(error)}\n`);
    }
  }
  if (json) deps.stdout(`${JSON.stringify(done, null, 2)}\n`);
  const cost = done.reduce((sum, rejudged) => sum + rejudged.costUsd, 0);
  deps.stderr(`${done.length} run(s) judged again with ${judge.model}; $${cost.toFixed(4)}\n`);
  return failed > 0 ? EXIT_FAILED : EXIT_OK;
}
