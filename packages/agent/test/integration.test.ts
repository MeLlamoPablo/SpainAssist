/**
 * End-to-end tests of the real agent host: builds dist/host.js, spawns it with `node` through
 * buildAgentLaunch + PiRpcClient, with the mock LLM as the model and a fake host bridge.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatRequest, createMockLlm, type MockLlm, type ScenarioInput } from '@sa/mock-llm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AgentHostConfig, buildAgentLaunch, PiRpcClient } from '../src/index';
import type { AgentEvent } from '../src/rpc/events';
import { COORDINATOR_TOOL_NAMES } from '../src/tools/names';
import { EVAL_MARKERS } from './helpers/eval-markers';
import { createFakeBridge, type FakeBridge, hang, runHandlers } from './helpers/fake-bridge';
import { createFakeSse, sseEvent } from './helpers/fake-sse';

const packageRoot = join(import.meta.dirname, '..');
const hostPath = join(packageRoot, 'dist', 'host.js');

/** A codemode call running `body` as the module's main. */
function codemode(body: string) {
  return {
    name: 'codemode',
    arguments: { source: `export async function main(api) {\n${body}\n}` },
  };
}

const scenario: ScenarioInput = {
  name: 'integration',
  rules: [
    {
      id: 'start',
      when: { turn: 0, lastUser: 'renovar el DNI' },
      reply: {
        text: 'Te ayudo a renovar el DNI. Apunto el plan.',
        toolCalls: [
          codemode(`const vault = await api.vault.read({ keys: ['addressProvince'] });
const province = vault.personal[0].value;
const approved = await api.user.confirm({ title: 'Pedir cita', message: 'Pido cita en ' + province });
return { province, approved, fee: new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(12) };`),
        ],
      },
    },
    {
      id: 'answer',
      when: { lastTool: 'codemode', lastToolResult: '"province": "(?<province>[^"]+)"' },
      reply: { text: 'Perfecto: pide cita en {{province}}.' },
    },
    { id: 'resume', when: { lastUser: 'sigues' }, reply: { text: 'Sí, seguimos con tu DNI.' } },
  ],
  fallback: { text: 'fallback' },
};

async function waitFor(
  events: AgentEvent[],
  predicate: (event: AgentEvent) => boolean,
  options: { from?: number; timeoutMs?: number } = {},
): Promise<AgentEvent> {
  const started = Date.now();
  for (;;) {
    const found = events.slice(options.from ?? 0).find(predicate);
    if (found) return found;
    if (Date.now() - started > (options.timeoutMs ?? 30_000)) {
      throw new Error(`Timed out. Events: ${events.map((e) => e.type).join(', ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const isRunEnd = (event: AgentEvent) => event.type === 'run_end';

beforeAll(() => {
  execFileSync(process.execPath, [join(packageRoot, 'scripts', 'build-host.mjs')], {
    stdio: 'pipe',
  });
  expect(existsSync(hostPath)).toBe(true);
}, 120_000);

describe('the shipped host bundle', () => {
  it('carries no eval, test or hook-entry code', () => {
    expect(readFileSync(hostPath, 'utf8')).not.toMatch(EVAL_MARKERS);
    const { sources } = JSON.parse(readFileSync(`${hostPath}.map`, 'utf8')) as {
      sources: string[];
    };
    expect(sources.some((source) => source.endsWith('src/host/run.ts'))).toBe(true);
    expect(
      sources.filter(
        (source) => !source.includes('node_modules') && /eval|\/test\/|runtime\.ts$/i.test(source),
      ),
    ).toEqual([]);
  });
});

describe('agent host over RPC (integration)', () => {
  let llm: MockLlm;
  let bridge: FakeBridge;
  let workDir: string;
  let clients: PiRpcClient[];

  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'sa-agent-it-'));
    clients = [];
    llm = await createMockLlm({ scenario, chunkSize: 7 });
    bridge = await createFakeBridge({
      'agent.credential': () => ({ credential: { type: 'api_key', key: 'llm-key-from-bridge' } }),
      ...runHandlers(),
      'vault.read': () => ({
        personal: [{ key: 'addressProvince', label: 'Provincia', value: 'Madrid' }],
        documents: [],
        credentials: [],
      }),
      'prompt.confirm': () => ({ kind: 'confirm', approved: true }),
    });
  });

  afterEach(async () => {
    for (const client of clients) await client.stop();
    await llm.close();
    await bridge.close();
    // Retried: on Windows a host that just exited can hold its files for a moment.
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  });

  interface StartOptions {
    role?: AgentHostConfig['role'];
    research?: AgentHostConfig['research'];
  }

  function config(
    model?: AgentHostConfig['model'],
    research?: AgentHostConfig['research'],
    role?: AgentHostConfig['role'],
  ): AgentHostConfig {
    return {
      role: role ?? 'agent',
      procedureId: 'p1',
      sessionFile: join(workDir, 'sessions', 'p1.jsonl'),
      language: 'es',
      model: model ?? { provider: 'custom', id: 'mock-model', baseUrl: llm.baseUrl },
      ...(research ? { research } : {}),
      // Community learnings, sharing included: the agent's API has both feedback calls.
      feedback: { submit: true, vote: true },
      dniePhone: true,
    };
  }

  async function start(
    model?: AgentHostConfig['model'],
    electron?: string,
    options: StartOptions = {},
  ) {
    const client = new PiRpcClient(
      buildAgentLaunch({
        nodeBinary: electron ?? process.execPath,
        electronRunAsNode: electron !== undefined,
        cwd: workDir,
        config: config(model, options.research, options.role),
        bridge: { url: bridge.url, token: bridge.token },
        hostPath,
      }),
    );
    clients.push(client);
    const events: AgentEvent[] = [];
    client.on((event) => events.push(event));
    const info = await client.start();
    return { client, events, info };
  }

  it('runs a full turn: a run that reads the vault and asks the user, final answer', async () => {
    const { client, events, info } = await start();
    expect(info.model).toEqual({ provider: 'custom', id: 'mock-model' });
    expect(await client.prompt('Hola, quiero renovar el DNI')).toBe('started');
    const end = await waitFor(events, isRunEnd);
    expect(end).toEqual({ type: 'run_end' });
    expect(client.running).toBe(false);

    const flow = events.filter(
      (e) => e.type !== 'log' && e.type !== 'usage' && e.type !== 'assistant_delta',
    );
    expect(flow.map((e) => (e.type === 'tool_start' ? `tool_start:${e.tool}` : e.type))).toEqual([
      'run_start',
      'assistant_start',
      'assistant_end',
      'tool_start:codemode',
      'tool_end',
      'assistant_start',
      'assistant_end',
      'run_end',
    ]);
    const ends = events.filter((e) => e.type === 'assistant_end');
    expect(ends[0]).toMatchObject({ text: 'Te ayudo a renovar el DNI. Apunto el plan.' });
    expect(ends.at(-1)).toMatchObject({ text: 'Perfecto: pide cita en Madrid.' });
    const deltas = events.filter((e) => e.type === 'assistant_delta');
    expect(deltas.length).toBeGreaterThan(3);
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    expect(toolEnds[0]).toMatchObject({
      tool: 'codemode',
      isError: false,
      details: { runId: 'run_1', status: 'succeeded' },
    });
    expect(events.some((e) => e.type === 'usage' && e.inputTokens > 0)).toBe(true);
    expect(events.some((e) => e.type === 'log' && e.message.startsWith('ready:'))).toBe(true);

    // The app received the run's calls, and its outcome.
    expect(bridge.callsTo('run.begin')).toHaveLength(1);
    expect(bridge.callsTo('vault.read')[0]?.params).toEqual({ keys: ['addressProvince'] });
    expect(bridge.callsTo('prompt.confirm')[0]?.params).toMatchObject({
      title: 'Pedir cita',
      message: 'Pido cita en Madrid',
    });
    expect(bridge.callsTo('run.end')[0]?.params).toMatchObject({
      outcome: { status: 'succeeded' },
    });
    expect(bridge.calls.every((c) => c.authorization === `Bearer ${bridge.token}`)).toBe(true);

    // What the model saw: our key, exactly our tools, exactly our prompt, no bridge secrets.
    const requests = llm.requests().filter((r) => r.path.endsWith('/chat/completions'));
    expect(requests).toHaveLength(2);
    // The module had Intl: the host found dist/intl beside itself.
    expect(JSON.stringify(requests[1]?.body)).toMatch(/12,00\s€/);
    for (const request of requests) {
      expect(request.headers.authorization).toBe('Bearer llm-key-from-bridge');
      expect(JSON.stringify(request.body)).not.toContain(bridge.token);
      expect(JSON.stringify(request)).not.toContain(workDir);
    }
    const body = requests[0]?.body as ChatRequest;
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['codemode']);
    const system = String(body.messages?.[0]?.content ?? '');
    expect(body.messages?.[0]?.role).toBe('system');
    expect(system.startsWith("You are one of Spain Assist's background agents")).toBe(true);
    expect(system).not.toContain('<cwd>');
    expect(system).toContain('Write for the user in Spanish');

    const sessionFile = join(workDir, 'sessions', 'p1.jsonl');
    // Windows has no POSIX modes (Node reports 0o666).
    if (process.platform !== 'win32') expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    const lines = readFileSync(sessionFile, 'utf8').trim().split('\n');
    expect(lines.join('\n')).toContain('Hola, quiero renovar el DNI');
    // The run's timeline, for trace viewers: a custom entry, outside the model's context.
    const traces = lines
      .map((line) => JSON.parse(line) as { type: string; customType?: string; data?: unknown })
      .filter((e) => e.type === 'custom' && e.customType === 'spainassist.run_trace');
    expect(traces.map((e) => e.data)).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        calls: [
          expect.objectContaining({ op: 'vault.read' }),
          expect.objectContaining({ op: 'user.confirm' }),
        ],
      }),
    ]);
  });

  it('runs the coordinator with only its own tools and prompt, delegating through the bridge', async () => {
    bridge.setHandler('agents.start', () => ({ agentId: 'a_1' }));
    llm.setScenario({
      rules: [
        {
          when: { turn: 0 },
          reply: {
            toolCalls: [
              {
                name: 'agent_start',
                arguments: {
                  status: 'Buscando cómo renovar el DNI…',
                  brief: 'Renovar el DNI: caduca pronto; vive en Madrid.',
                },
              },
            ],
          },
        },
        { when: { lastTool: 'agent_start' }, reply: { text: 'Me pongo con ello.' } },
      ],
    });
    const { client, events } = await start(undefined, undefined, { role: 'orchestrator' });
    await client.prompt('Quiero renovar el DNI');
    await waitFor(events, isRunEnd);
    expect(bridge.callsTo('agents.start')[0]?.params).toEqual({
      status: 'Buscando cómo renovar el DNI…',
      brief: 'Renovar el DNI: caduca pronto; vive en Madrid.',
    });
    const body = llm.requests().filter((r) => r.path.endsWith('/chat/completions'))[0]
      ?.body as ChatRequest;
    // No research, browser or runs: everything goes through background agents.
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual([...COORDINATOR_TOOL_NAMES]);
    expect(String(body.messages?.[0]?.content).startsWith('You are Spain Assist.')).toBe(true);
    const toolResult = llm.requests().at(-1)?.body as ChatRequest;
    expect(JSON.stringify(toolResult.messages)).toContain('Started agent a_1');
  });

  it('keeps document links as ids, shows the model names, and has it write a wrong one again', async () => {
    const id = '31fd58e9-8e9f-4436-81b6-496c5a011435';
    bridge.setHandler('vault.documents', () => ({
      documents: [{ id, name: 'Modelo 790-012.pdf' }],
    }));
    const wrong = '[Modelo 790-012](<sa:document/Modelo 790-021.pdf>)';
    llm.setScenario({
      rules: [
        {
          when: {
            lastUser: '^Your last message links [\\s\\S]*\\n- (?<name>Modelo 790-012[^\\n]*)',
          },
          reply: { text: 'Aquí tienes el impreso.\n\n[Modelo 790-012](<sa:document/{{name}}>)' },
        },
        {
          when: { lastUser: 'impreso' },
          reply: { text: `Aquí tienes el impreso.\n\n${wrong}` },
        },
      ],
    });
    const { client, events } = await start(undefined, undefined, { role: 'orchestrator' });
    await client.prompt('Dame el impreso');
    await waitFor(events, isRunEnd);
    expect(bridge.callsTo('vault.read')).toEqual([]);
    const last = llm.requests().at(-1)?.body as ChatRequest;
    const rewrite = JSON.stringify(last.messages?.at(-1));
    expect(rewrite).toContain(
      'links \\"Modelo 790-021.pdf\\", but no saved document has that name',
    );
    expect(rewrite).not.toContain(id);
    const flow = events.filter((e) => e.type !== 'log' && e.type !== 'usage');
    const first = flow.find((e) => e.type === 'assistant_start');
    expect(flow.filter((e) => e.type !== 'assistant_delta').map((e) => e.type)).toEqual([
      'run_start',
      'assistant_start',
      'assistant_end',
      'assistant_rewrite',
      'assistant_start',
      'assistant_end',
      'run_end',
    ]);
    expect(flow).toContainEqual({
      type: 'assistant_rewrite',
      messageId: first?.type === 'assistant_start' ? first.messageId : '',
    });
    // The app gets (and the session keeps) the link by id.
    expect(flow.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: `Aquí tienes el impreso.\n\n[Modelo 790-012](sa:document/${id})`,
    });

    // A model that gets it wrong again is not asked twice; it reads its old links by name.
    llm.setScenario({ rules: [], fallback: { text: `Sigue mal.\n\n${wrong}` } });
    const from = events.length;
    const requests = llm.requests().length;
    await client.prompt('Dámelo otra vez');
    await waitFor(events, isRunEnd, { from });
    expect(llm.requests().length - requests).toBe(2);
    const context = JSON.stringify(llm.requests()[requests]?.body);
    expect(context).toContain('[Modelo 790-012](<sa:document/Modelo 790-012.pdf>)');
    expect(context).not.toContain(id);
    expect(events.slice(from).filter((e) => e.type === 'assistant_rewrite')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: `Sigue mal.\n\n${wrong}`,
    });
  });

  it('gives the codemode coordinator only delegation tools, and leaves its messages as written', async () => {
    llm.setScenario({
      rules: [{ when: { lastUser: 'tasa' }, reply: { text: '¿Para qué TIE es la tasa?' } }],
    });
    const { client, events } = await start(undefined, undefined, { role: 'orchestrator' });
    await client.prompt('Quiero pagar la tasa de la TIE');
    await waitFor(events, isRunEnd);
    const completions = llm.requests().filter((r) => r.path.endsWith('/chat/completions'));
    const body = completions[0]?.body as ChatRequest;
    // No research, interfaces or procedures of its own: only agents and reading cards.
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual([...COORDINATOR_TOOL_NAMES]);
    expect(String(body.messages?.[0]?.content)).toContain('Never ask in chat');
    // The prompt asks for no questions in chat; the host doesn't make it write one again.
    expect(completions).toHaveLength(1);
    const flow = events.filter((e) => e.type !== 'log' && e.type !== 'usage');
    expect(flow.filter((e) => e.type === 'assistant_rewrite')).toHaveLength(0);
    expect(flow.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: '¿Para qué TIE es la tasa?',
    });
  });

  it('has the model go on when a reply hit the output limit while thinking', async () => {
    llm.setScenario({
      rules: [
        { when: { lastUser: '^Your last reply hit the output limit' }, reply: { text: 'Hecho.' } },
        { when: { lastUser: 'piensa' }, reply: { reasoning: 'Veamos…', finishReason: 'length' } },
      ],
    });
    const { client, events } = await start();
    await client.prompt('piensa mucho');
    await waitFor(events, isRunEnd);
    expect(llm.requests().filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(2);
    expect(events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: 'Hecho.',
    });
  });

  it('has no web research without a voucher', async () => {
    const { client, events } = await start();
    await client.prompt('¿Sigues ahí?');
    await waitFor(events, isRunEnd);
    const body = llm.requests().at(-1)?.body as ChatRequest;
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['codemode']);
    expect(String(body.messages?.[0]?.content)).toContain('Web research is not configured');
  });

  it('resumes the session file after a restart', async () => {
    const first = await start();
    await first.client.prompt('Hola, quiero renovar el DNI');
    await waitFor(first.events, isRunEnd);
    await first.client.stop();
    expect(first.events.at(-1)).toMatchObject({ type: 'process_exit', code: 0 });
    llm.reset();

    const second = await start();
    expect(second.info.messageCount).toBeGreaterThan(4);
    await second.client.prompt('¿Sigues ahí?');
    const end = await waitFor(second.events, isRunEnd);
    expect(end).toEqual({ type: 'run_end' });
    expect(second.events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: 'Sí, seguimos con tu DNI.',
    });
    const resumed = llm.requests()[0]?.body as ChatRequest | undefined;
    const messages = resumed?.messages ?? [];
    const texts = messages.map((m) => JSON.stringify(m.content));
    expect(texts.some((t) => t.includes('Hola, quiero renovar el DNI'))).toBe(true);
    expect(texts.some((t) => t.includes('Perfecto: pide cita en Madrid.'))).toBe(true);
    expect(texts.at(-1)).toContain('Sigues');
    // Exactly one system prompt, the current one.
    expect(messages.filter((m) => m.role === 'system' || m.role === 'developer')).toHaveLength(1);
    expect(String(messages[0]?.content)).toContain(
      "You are one of Spain Assist's background agents",
    );
  });

  it('records a provider or thinking level change when a session resumes, once', async () => {
    bridge.setHandler('agent.credential', () => ({
      credential: { type: 'api_key', key: 'llm-key-from-bridge' },
    }));
    const selections = () =>
      readFileSync(join(workDir, 'sessions', 'p1.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((e) => e.type === 'model_change' || e.type === 'thinking_level_change')
        .map(({ type, provider, modelId, thinkingLevel }) =>
          type === 'model_change' ? `${provider}/${modelId}` : `thinking ${thinkingLevel}`,
        );
    const chatgpt: AgentHostConfig['model'] = {
      provider: 'custom',
      id: 'mock-model',
      baseUrl: llm.baseUrl,
      reasoning: true,
      thinkingLevel: 'high',
    };
    // The subscription's limit is hit: the app resumes the agent on a voucher.
    const voucher: AgentHostConfig['model'] = {
      provider: 'litellm',
      id: 'anthropic/claude-haiku-5.5',
      baseUrl: llm.baseUrl,
      thinkingLevel: 'medium',
    };
    const first = await start(chatgpt);
    await first.client.prompt('Hola, quiero renovar el DNI');
    await waitFor(first.events, isRunEnd);
    await first.client.stop();
    expect(selections()).toEqual(['custom/mock-model', 'thinking high']);

    for (let restart = 0; restart < 2; restart++) {
      const resumed = await start(voucher);
      await resumed.client.prompt('¿Sigues ahí?');
      await waitFor(resumed.events, isRunEnd);
      await resumed.client.stop();
    }
    expect(selections()).toEqual([
      'custom/mock-model',
      'thinking high',
      'litellm/anthropic/claude-haiku-5.5',
      'thinking medium',
    ]);
  });

  it('aborts promptly while a tool waits for the user, and keeps working afterwards', async () => {
    bridge.setHandler('prompt.confirm', hang);
    const { client, events } = await start();
    await client.prompt('Hola, quiero renovar el DNI');
    const call = await bridge.waitForCall('prompt.confirm', 30_000);
    expect(client.running).toBe(true);
    const startedAt = Date.now();
    await client.abort();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await bridge.waitForAbort(call);
    const end = await waitFor(events, isRunEnd);
    expect(end).toMatchObject({ type: 'run_end', aborted: true });

    const from = events.length;
    await client.prompt('¿Sigues ahí?');
    expect(await waitFor(events, isRunEnd, { from })).toEqual({ type: 'run_end' });
    expect(client.alive).toBe(true);
  });

  it('stopping the host mid-run ends the run as aborted', async () => {
    bridge.setHandler('prompt.confirm', hang);
    const { client, events } = await start();
    await client.prompt('Hola, quiero renovar el DNI');
    await bridge.waitForCall('prompt.confirm', 30_000);
    await client.stop();
    expect(events.find(isRunEnd)).toMatchObject({ type: 'run_end', aborted: true });
    expect(events.at(-1)).toMatchObject({ type: 'process_exit' });
    expect(client.alive).toBe(false);
    await expect(client.prompt('hola')).rejects.toThrow(/not running/);
  });

  it('abandons a pending authentication request before running corrected instructions', async () => {
    llm.setScenario({
      rules: [
        {
          when: { turn: 0, lastUser: '^Descarga el documento$' },
          reply: {
            toolCalls: [
              codemode(
                `return await api.user.requestAction({ kind: 'qr_scan', title: 'Confirma el acceso', message: 'Escanea el QR', showBrowser: false });`,
              ),
            ],
          },
        },
        {
          when: { lastUser: 'Usa otro método' },
          reply: { text: 'Revisaré el método disponible.' },
        },
      ],
      fallback: { text: 'unexpected old plan' },
    });
    bridge.setHandler('prompt.userAction', hang);
    const { client, events } = await start();
    await client.prompt('Descarga el documento');
    const call = await bridge.waitForCall('prompt.userAction', 30_000);
    await client.followUp('outdated instruction');
    const beforeAbort = llm.requests().length;
    await client.abort();
    await bridge.waitForAbort(call);
    expect(await waitFor(events, isRunEnd)).toMatchObject({ aborted: true });
    expect(llm.requests()).toHaveLength(beforeAbort);
    const from = events.length;
    expect(await client.prompt('Usa otro método')).toBe('started');
    expect(await waitFor(events, isRunEnd, { from })).toEqual({ type: 'run_end' });
    expect(events.filter((event) => event.type === 'assistant_end').at(-1)).toMatchObject({
      text: 'Revisaré el método disponible.',
    });
    expect(llm.requests()).toHaveLength(beforeAbort + 1);
    expect(bridge.callsTo('prompt.userAction')).toHaveLength(1);
  });

  it('reports provider errors (exhausted voucher) and refuses shell commands', async () => {
    llm.setScenario({
      rules: [{ reply: { error: { status: 402, message: 'Key limit exceeded' } } }],
    });
    const { client, events } = await start();
    await client.prompt('Hola');
    const end = await waitFor(events, isRunEnd);
    expect(end).toMatchObject({ type: 'run_end', errorKind: 'quota' });
    expect(end.type === 'run_end' && end.error).toContain('Key limit exceeded');
    await expect(client.send({ type: 'bash', command: 'echo hi' })).rejects.toThrow(/not allowed/);
  });

  it('uses the placeholder key for keyless custom endpoints', async () => {
    bridge.setHandler('agent.credential', () => ({ credential: null }));
    const { client, events } = await start();
    await client.prompt('¿Sigues ahí?');
    await waitFor(events, isRunEnd);
    expect(llm.requests().at(-1)?.headers.authorization).toBe('Bearer sa-no-key');
  });

  // Optional: SA_TEST_ELECTRON=<path to the Electron binary> runs the host the way the app does.
  const electronBinary = process.env.SA_TEST_ELECTRON;
  it.skipIf(!electronBinary)('runs under Electron as Node (ELECTRON_RUN_AS_NODE=1)', async () => {
    const { client, events } = await start(undefined, electronBinary);
    await client.prompt('Hola, quiero renovar el DNI');
    expect(await waitFor(events, isRunEnd)).toEqual({ type: 'run_end' });
    expect(events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
      text: 'Perfecto: pide cita en Madrid.',
    });
  });

  it('drives the LiteLLM gateway (vouchers) as an OpenAI-compatible provider', async () => {
    bridge.setHandler('agent.credential', (params) => ({
      credential:
        params.providerId === 'litellm' ? { type: 'api_key', key: 'sk-litellm-voucher' } : null,
    }));
    const { client, events, info } = await start({
      provider: 'litellm',
      id: 'openai/gpt-6-luna',
      baseUrl: llm.baseUrl,
      maxTokens: 4096,
      thinkingLevel: 'low',
    });
    expect(info.model).toEqual({ provider: 'litellm', id: 'openai/gpt-6-luna' });
    await client.prompt('¿Sigues ahí?');
    expect(await waitFor(events, isRunEnd)).toEqual({ type: 'run_end' });
    const request = llm.requests().at(-1);
    const body = request?.body as Record<string, unknown>;
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.headers.authorization).toBe('Bearer sk-litellm-voucher');
    expect(body.model).toBe('openai/gpt-6-luna');
    expect(body.max_tokens).toBe(4096);
    // Standard OpenAI reasoning parameter (LiteLLM maps it), not OpenRouter's `reasoning` object.
    expect(body.reasoning_effort).toBe('low');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('store');
    expect(JSON.stringify(body.messages)).not.toContain('"developer"');
    expect(request?.headers['x-session-affinity']).toBeUndefined();
    expect(request?.headers['x-session-id']).toBeUndefined();
  });

  it('researches through the key server with the voucher key', async () => {
    const run = '0b6c1d7e-2f3a-4b5c-8d9e-0f1a2b3c4d5e';
    const keyServer = await createFakeSse({
      frames: [
        sseEvent('created', { type: 'created', id: run, priceUsd: 0.05 }),
        sseEvent('progress', { type: 'progress', id: run, status: 'running', elapsedSeconds: 1 }),
        sseEvent('completed', {
          type: 'completed',
          id: run,
          output: { type: 'text', content: 'Research complete: NIE', basis: [] },
        }),
      ],
      delayMs: 20,
    });
    bridge.setHandler('agent.credential', (params) => ({
      credential:
        params.providerId === 'litellm' ? { type: 'api_key', key: 'sk-litellm-voucher' } : null,
    }));
    try {
      llm.setScenario({
        rules: [
          {
            when: { turn: 0 },
            reply: {
              toolCalls: [
                codemode(`return await api.search({ prompt: 'renovar NIE', mode: 'balanced' });`),
              ],
            },
          },
          {
            when: { lastTool: 'codemode', lastToolResult: 'Research complete' },
            reply: { text: 'Hecho.' },
          },
        ],
        fallback: { text: 'fallback' },
      });
      const { client, events } = await start(
        { provider: 'litellm', id: 'openai/gpt-6-luna', baseUrl: llm.baseUrl },
        undefined,
        { research: { keyServerUrl: new URL(keyServer.url).origin } },
      );
      await client.prompt('Quiero renovar el NIE');
      await waitFor(events, isRunEnd);
      expect(events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
        text: 'Hecho.',
      });
      expect(keyServer.requests).toHaveLength(1);
      expect(keyServer.requests[0]).toMatchObject({
        url: '/v1/research',
        headers: { authorization: 'Bearer sk-litellm-voucher', accept: 'text/event-stream' },
        body: { input: 'renovar NIE', mode: 'balanced' },
      });
      const requests = llm.requests().filter((r) => r.path.endsWith('/chat/completions'));
      const body = requests[0]?.body as ChatRequest;
      expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['codemode']);
      const prompt = String(body.messages?.[0]?.content);
      expect(prompt).toContain('Research with api.search (one well-built');
      expect(prompt).not.toContain('Web research is not configured');
      // The voucher key reaches only the key server: never the model or the session file.
      for (const request of requests) {
        const { headers: _headers, ...rest } = request;
        expect(JSON.stringify(rest)).not.toContain('sk-litellm-voucher');
      }
      expect(readFileSync(join(workDir, 'sessions', 'p1.jsonl'), 'utf8')).not.toContain(
        'sk-litellm-voucher',
      );
    } finally {
      await keyServer.close();
    }
  });

  it('BYOK and custom endpoints research with Exa and the user key, not the key server', async () => {
    const exa = await createFakeSse({
      frames: [
        sseEvent('message', {
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    {
                      title: 'Renovar el NIE',
                      url: 'https://sede.gob.es/nie',
                      text: 'Research complete',
                    },
                  ],
                }),
              },
            ],
          },
        }),
      ],
    });
    bridge.setHandler('agent.exaKey', () => ({ key: 'exa-user-key' }));
    try {
      llm.setScenario({
        rules: [
          {
            when: { turn: 0 },
            reply: {
              toolCalls: [codemode(`return await api.search('renovar NIE');`)],
            },
          },
          {
            when: { lastTool: 'codemode', lastToolResult: 'Research complete' },
            reply: { text: 'Hecho.' },
          },
        ],
        fallback: { text: 'fallback' },
      });
      const { client, events } = await start(undefined, undefined, {
        research: { exa: true, exaBaseUrl: new URL(exa.url).origin },
      });
      await client.prompt('Quiero renovar el NIE');
      await waitFor(events, isRunEnd);
      expect(events.filter((e) => e.type === 'assistant_end').at(-1)).toMatchObject({
        text: 'Hecho.',
      });
      expect(exa.requests).toHaveLength(1);
      expect(exa.requests[0]).toMatchObject({
        url: '/mcp?tools=web_search_advanced_exa,web_fetch_exa',
        headers: { 'x-api-key': 'exa-user-key' },
        body: {
          method: 'tools/call',
          params: {
            name: 'web_search_advanced_exa',
            arguments: { query: 'renovar NIE', userLocation: 'ES' },
          },
        },
      });
      const requests = llm.requests().filter((r) => r.path.endsWith('/chat/completions'));
      const body = requests[0]?.body as ChatRequest;
      expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['codemode']);
      const prompt = String(body.messages?.[0]?.content);
      expect(prompt).toContain('Research with api.search (Exa:');
      // The Exa key reaches only Exa: never the model or the session file.
      for (const request of requests) {
        expect(JSON.stringify(request)).not.toContain('exa-user-key');
      }
      expect(readFileSync(join(workDir, 'sessions', 'p1.jsonl'), 'utf8')).not.toContain(
        'exa-user-key',
      );
    } finally {
      await exa.close();
    }
  });

  it('drives a built-in provider (OpenRouter) pointed at the mock LLM with capped tokens', async () => {
    bridge.setHandler('agent.credential', (params) => ({
      credential:
        params.providerId === 'openrouter' ? { type: 'api_key', key: 'sk-mock-voucher' } : null,
    }));
    const { client, events, info } = await start({
      provider: 'openrouter',
      id: 'mock-model',
      baseUrl: llm.baseUrl,
      maxTokens: 4096,
    });
    expect(info.model).toEqual({ provider: 'openrouter', id: 'mock-model' });
    await client.prompt('¿Sigues ahí?');
    expect(await waitFor(events, isRunEnd)).toEqual({ type: 'run_end' });
    const request = llm.requests().at(-1);
    const body = request?.body as Record<string, unknown>;
    expect(request?.headers.authorization).toBe('Bearer sk-mock-voucher');
    expect(body.model).toBe('mock-model');
    expect(body.max_completion_tokens ?? body.max_tokens).toBe(4096);
    // PI_TELEMETRY=0: no pi.dev attribution headers.
    expect(request?.headers['http-referer']).toBeUndefined();
    expect(request?.headers['x-openrouter-title']).toBeUndefined();
  });
});
