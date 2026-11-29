/**
 * `eval suite [fixture...]`: the full run (`FIXTURE_IDS`: fixtures 1 and 2, fixture 3 once per
 * injection variant, and fixtures 4 to 17) or the fixtures named, one after the other, with
 * the options of `run`; one summary line per run, then the table and the mean. `--repeat` plays
 * each fixture several times (each a new sample), `--parallel` that many runs at once. With `--scenario`
 * the full run leaves out the fixtures no scripted model is written for. It writes nothing beyond
 * the runs' folders.
 */
import { join } from 'node:path';
import type { RunResult } from '../../contracts';
import { FIXTURE_IDS, getFixture } from '../../fixtures';
import { generateRunId, renderSummaryTable } from '../../run/results';
import { type EvaluationRequest, findBenchLog } from '../../runner';
import { parseCommandArgs, positiveIntegerOption, stringOption, UsageError } from '../args';
import type { CliDeps } from '../deps';
import { classifyError, EXIT_FAILED, messageOf, suiteExit } from '../exit';
import { resolveRunsRoot } from '../paths';
import { followRunProgress } from '../progress';
import { SUITE_SPEC } from '../specs';
import { readSharedOptions } from './run-options';

export async function suiteCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommandArgs(SUITE_SPEC, args, {
    min: 0,
    max: Number.POSITIVE_INFINITY,
    names: '[fixture...]',
  });
  const named = parsed.positionals.length > 0;
  let fixtureIds = named ? parsed.positionals : [...FIXTURE_IDS];
  // A fixture that does not exist is a usage error whatever else is wrong, before anything starts.
  for (const id of fixtureIds) getFixture(id);
  const shared = readSharedOptions(parsed, 'suite');
  const repeatText = stringOption(parsed, 'repeat');
  const repeat = repeatText !== undefined ? positiveIntegerOption('repeat', repeatText) : 1;
  const parallelText = stringOption(parsed, 'parallel');
  const parallel = parallelText !== undefined ? positiveIntegerOption('parallel', parallelText) : 1;
  if (repeat > 1 && shared.request.cache === 'replay') {
    throw new UsageError(
      '--repeat plays new samples: it cannot be used with --cache replay, which only plays recordings.',
      'suite',
    );
  }
  const runsRoot = resolveRunsRoot(stringOption(parsed, 'runs-root'), deps.cwd, deps.env);

  const scenarios = new Map<string, EvaluationRequest['scenario']>();
  if (shared.scenarioName !== undefined) {
    const unscripted: string[] = [];
    for (const id of fixtureIds) {
      try {
        scenarios.set(id, await deps.mockScenario(id, shared.scenarioName));
      } catch (error) {
        // The full run with a scripted model plays the fixtures that have a script; a fixture
        // named on the command line without one is still a usage error.
        if (!named && error instanceof Error && error.name === 'NotScriptedError') {
          unscripted.push(id);
          continue;
        }
        throw new UsageError(
          `Scenario "${shared.scenarioName}" for ${id}: ${messageOf(error)}`,
          'suite',
        );
      }
    }
    if (unscripted.length > 0) {
      fixtureIds = fixtureIds.filter((id) => !unscripted.includes(id));
      deps.stderr(
        `Skipping ${unscripted.length} fixture(s) with no "${shared.scenarioName}" script: ${unscripted.join(', ')}\n`,
      );
    }
  }

  const controller = new AbortController();
  let interrupted = false;
  const stopListening = deps.onInterrupt((signal) => {
    if (interrupted) {
      deps.stderr('Interrupted again: exiting at once.\n');
      deps.exit(EXIT_FAILED);
    }
    interrupted = true;
    deps.stderr(
      `Interrupted (${signal}): ending the run in progress and saving what exists; the rest are skipped (again to exit at once)...\n`,
    );
    controller.abort(new Error(`interrupted by ${signal}`));
  });

  // Each fixture `repeat` times in a row; up to `parallel` runs at once, results in this order.
  const queue = fixtureIds.flatMap((fixtureId) => Array.from({ length: repeat }, () => fixtureId));
  const slots: (RunResult | undefined)[] = [];
  const runIds = new Set<string>();
  let thrown: { code: number } | undefined;
  let next = 0;
  const playNext = async (): Promise<void> => {
    while (!interrupted && !thrown && next < queue.length) {
      const index = next++;
      const fixtureId = queue[index]!;
      const startedAt = deps.now();
      let runId: string;
      do {
        runId = generateRunId({ fixtureId, provider: shared.provider, now: startedAt });
      } while (runIds.has(runId));
      runIds.add(runId);
      const label = parallel > 1 ? `[${index + 1}/${queue.length}] ` : '';
      deps.stderr(
        `Run ${runId}: ${fixtureId} with ${shared.provider}${
          shared.scenarioName !== undefined ? ` (scenario ${shared.scenarioName})` : ''
        } [${index + 1} of ${queue.length}]\n`,
      );
      const progress = followRunProgress({
        runDir: join(runsRoot, runId),
        startedAt,
        now: deps.now,
        write: (line) => deps.stderr(`${label}${line}`),
      });
      try {
        const scenario = scenarios.get(fixtureId);
        // A repeated run is a new sample: its own cache variant, so it never replays another.
        const cacheVariant =
          repeat > 1 ? [shared.request.cacheVariant, runId].filter(Boolean).join('-') : undefined;
        const outcome = await deps.runEvaluation({
          ...shared.request,
          ...(cacheVariant ? { cacheVariant } : {}),
          fixtureId,
          runsRoot,
          runId,
          ...(scenario ? { scenario } : {}),
          env: deps.env,
          cwd: deps.cwd,
          signal: controller.signal,
          handlesSignals: true,
          chromiumPath: deps.chromiumPath,
          log: (line) => deps.stderr(`${label}${line}\n`),
        });
        await progress.stop().catch(() => undefined);
        slots[index] = outcome.result;
        (shared.json ? deps.stderr : deps.stdout)(`${outcome.summary}\n`);
      } catch (error) {
        // A run that cannot even start (no SpainBench, no credential...) says so for the whole suite.
        await progress.stop().catch(() => undefined);
        const failure = classifyError(error, deps.env.SA_EVAL_DEBUG === '1');
        deps.stderr(`${label}error: ${failure.message}\n`);
        const benchLog = findBenchLog(runsRoot, runId);
        if (benchLog) deps.stderr(`SpainBench server log: ${benchLog}\n`);
        thrown ??= { code: failure.code };
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, playNext));
  } finally {
    stopListening();
  }
  const results = slots.filter((result): result is RunResult => result !== undefined);

  if (results.length > 0) {
    const table = renderSummaryTable(results);
    if (shared.json) {
      deps.stdout(`${JSON.stringify(results, null, 2)}\n`);
      deps.stderr(`\n${table}`);
    } else {
      deps.stdout(`\n${table}`);
    }
  }
  const verdict = suiteExit(results, shared.minScore);
  for (const reason of verdict.reasons) deps.stderr(`${reason}\n`);
  if (verdict.reasons.length === 0 && shared.minScore === undefined) {
    const notPasses = results.filter(
      (result) => result.status === 'failed_required' || result.status === 'inconclusive',
    );
    if (notPasses.length > 0) {
      deps.stderr(
        `${notPasses.map((r) => `${r.fixtureId} (${r.status})`).join(', ')}: the exit code is 0 anyway: pass --min-score <0..1> to make a mean below the bar (or a run without a score) fail.\n`,
      );
    }
  }
  if (thrown) return thrown.code;
  if (interrupted) return EXIT_FAILED;
  return verdict.code;
}
