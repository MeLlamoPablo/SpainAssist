import { createHash } from 'node:crypto';
import { AGENT_REPORT_PREFIX } from '@sa/agent';
import {
  type ActivityItem,
  ASSISTANT_AGENT_ID,
  type DocumentMeta,
  hiddenFromAgents,
  type Language,
  type Procedure,
  REPORT_TOOL,
} from '@sa/shared';
import type { AgentManager, Delivery } from '../agents/manager';
import type { RunResult } from '../chat/mapper';
import type { PromptManager } from '../chat/prompts';
import type { ConversationService } from '../conversation/service';
import { BridgeError, friendlyAgentError, NoProviderError } from '../core/errors';
import { t } from '../core/i18n';
import type { Logger } from '../core/logger';
import { type Clock, errorMessage } from '../core/util';
import type { VaultPort } from '../ports';
import type { ProcedureService } from '../procedures/service';
import type { CodemodeAgents } from './agents';
import type { RunRecord, RunService } from './runs';

/** How the blocks that open a user's message start (`decorateUserMessage`; `dev/rewind.ts` strips them). */
export const PROCEDURES_PREFACE = '[Procedures';
export const INTERRUPTED_NOTE = '[Interrupted runs';

/** The most recent saved documents an agent's first message names (the rest: api.vault.read). */
const MAX_INDEXED_DOCUMENTS = 30;

/** Upward messages stay short: the coordinator's context lives forever. */
const MAX_REPORT_CHARS = 800;

export interface CodemodeCoordinatorDeps {
  agents: AgentManager;
  directory: CodemodeAgents;
  runs: RunService;
  procedures: ProcedureService;
  conversation: ConversationService;
  prompts: PromptManager;
  logger: Logger;
  clock: Clock;
  lang(): Language;
  documents(): DocumentMeta[];
  vault(): Pick<VaultPort, 'listPersonal' | 'listCredentials'>;
}

/**
 * The codemode harness's glue in main (docs/codemode.md): the coordinator's background agents,
 * independent of procedures.
 *   - down: `agents.start/message/stop` from the coordinator's tools (agent_start, …);
 *   - up: an agent's turn ends → a short report to the coordinator;
 *   - resume: a run waits for the user and no process runs it (the app restarted) → its agent
 *     is woken and its host runs it again from the agent's state.
 * Every agent's first message, and later ones when they changed, carry the procedures' cards.
 */
export class CodemodeCoordinator {
  private readonly deliveries = new Set<Promise<unknown>>();
  /** Last digest of procedures each agent was sent. */
  private readonly digests = new Map<string, string>();
  /** When each agent's current run started (for its report's documents). */
  private readonly waking = new Set<string>();

  constructor(private readonly deps: CodemodeCoordinatorDeps) {}

  private now(): string {
    return this.deps.clock().toISOString();
  }

  // --- what agents read -----------------------------------------------------------------------

  /** The procedures' cards, compact, for an agent's message (only when they changed for it). */
  procedurePreface(agentId: string, force = false): string {
    const list = this.deps.procedures.list().filter((p) => !p.archived);
    const lines = list.map((p) => {
      const next = p.nextAction ? ` · next (${p.nextAction.owner}): ${p.nextAction.text}` : '';
      const missing = p.requirements.filter((r) => r.status === 'missing').map((r) => r.label);
      const current = p.steps.find((s) => s.status === 'current');
      return `- ${p.id} v${p.version ?? 0} "${p.title}" · ${p.status}${current ? ` · step: ${current.title}` : ''}${missing.length ? ` · missing: ${missing.slice(0, 5).join(', ')}` : ''}${next}`;
    });
    const digest = createHash('sha256').update(lines.join('\n')).digest('hex');
    if (!force && this.digests.get(agentId) === digest) return '';
    this.digests.set(agentId, digest);
    const fresh = agentId === ASSISTANT_AGENT_ID ? 'procedure_read' : 'api.procedures.list()';
    return lines.length
      ? `${PROCEDURES_PREFACE} (as the user sees them; ${fresh} for fresh ones)]\n${lines.join('\n')}\n\n`
      : `${PROCEDURES_PREFACE}: none yet]\n\n`;
  }

  /**
   * What the vault holds, without values, for an agent's first message: it then writes its
   * first interface knowing what is saved, and reads only the values it needs.
   */
  private vaultIndex(): string {
    const vault = this.deps.vault();
    const personal = vault
      .listPersonal()
      .filter((p) => !hiddenFromAgents(p.key))
      .map((p) => `${p.key} (${p.label})`);
    const documents = this.deps
      .documents()
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d) => JSON.stringify(d.name));
    const credentials = vault.listCredentials().map((c) => `${c.kind} ${JSON.stringify(c.label)}`);
    if (!personal.length && !documents.length && !credentials.length)
      return '[Saved data: none yet]\n\n';
    const more = documents.length - MAX_INDEXED_DOCUMENTS;
    const lines = [
      personal.length ? `Personal: ${personal.join(', ')}` : '',
      documents.length
        ? `Documents, newest first: ${documents.slice(0, MAX_INDEXED_DOCUMENTS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
        : '',
      credentials.length ? `Credentials: ${credentials.join(', ')}` : '',
    ].filter(Boolean);
    return `[Saved data (names only: api.vault.read gives the values, api.documents.read a document)]\n${lines.join('\n')}\n\n`;
  }

  /** Runs of this agent interrupted while it was away (told once; it decides what to do). */
  private interruptedNote(agentId: string): string {
    const list = this.deps.runs.takeInterrupted(agentId);
    if (!list.length) return '';
    return `${INTERRUPTED_NOTE} (the app or your process restarted while they ran; memoized steps and closed interfaces are kept, run them again to continue): ${list.map(name).join(', ')}]\n\n`;
  }

  /**
   * Forgets which procedures the agent was sent, so that its next message carries them again
   * (its context lost them: `chat.rewind`).
   */
  forgetProcedures(agentId: string): void {
    this.digests.delete(agentId);
  }

  /** The user's chat message as the coordinator reads it. */
  decorateUserMessage(text: string): string {
    return `${this.procedurePreface(ASSISTANT_AGENT_ID)}${text}`;
  }

  // --- agents (the coordinator's agent_* tools) ----------------------------------------------

  async startAgent(
    parentId: string,
    input: { status: string; brief: string; procedures?: string[] },
  ): Promise<string> {
    for (const id of input.procedures ?? [])
      if (!this.deps.procedures.has(id))
        throw new BridgeError('not_found', `No procedure "${id}".`);
    const record = await this.deps.directory.create({
      status: input.status,
      brief: input.brief,
      parentId,
      procedures: input.procedures ?? [],
    });
    const text = [
      this.procedurePreface(record.id, true),
      this.vaultIndex(),
      input.procedures?.length
        ? `[Procedures to continue: ${input.procedures.join(', ')}]\n\n`
        : '',
      `[Brief from the coordinator]\n${input.brief}`,
    ].join('');
    this.deps.directory.sinkFor(record.id).upsertItem({
      id: this.deps.directory.sinkFor(record.id).newItemId('u'),
      createdAt: this.now(),
      type: 'user',
      text: input.brief,
    });
    this.deps.directory.setRunning(record.id, true);
    this.track(this.send(record.id, text, { followUp: true }));
    return record.id;
  }

  async messageAgent(
    agentId: string,
    message: string,
    urgent = false,
    status?: string,
  ): Promise<Delivery & { steered?: true }> {
    this.requireAgent(agentId);
    this.deps.directory.setStopped(agentId, false);
    if (status) this.deps.directory.setStatus(agentId, status);
    const text = `${this.procedurePreface(agentId)}${this.interruptedNote(agentId)}[Message from the coordinator]\n${message}`;
    // A message for an agent that waits for the user on an interface is urgent: the user probably
    // answers or corrects it there. An urgent message steers the open turn, and the agent's runs
    // end so that it reads the message now.
    const runs = this.deps.runs
      .list()
      .filter((r) => r.agentId === agentId && r.status !== 'interrupted');
    const now = urgent || runs.some((r) => r.status === 'waiting_user');
    const delivery = await this.send(
      agentId,
      text,
      now ? { cancelPrompts: true } : { followUp: true },
    );
    if (now) for (const run of runs) await this.deps.runs.cancel(run.id);
    return now && delivery.delivered === 'queued' ? { ...delivery, steered: true } : delivery;
  }

  async stopAgent(agentId: string): Promise<boolean> {
    this.requireAgent(agentId);
    const wasActive = this.deps.agents.isActive(agentId);
    await this.deps.agents.abort(agentId);
    await this.deps.agents.stop(agentId);
    this.deps.directory.setStopped(agentId, true);
    this.deps.directory.setRunning(agentId, false);
    return wasActive;
  }

  listAgents() {
    return this.deps.directory
      .infos()
      .filter((a) => a.kind === 'agent')
      .map((a) => ({
        id: a.id,
        status: a.status,
        activity: a.activity,
        ...(a.now ? { now: a.now } : {}),
        procedures: a.procedures,
      }));
  }

  private requireAgent(agentId: string): void {
    if (this.deps.directory.kindOf(agentId) !== 'agent')
      throw new BridgeError('not_found', `No agent "${agentId}". agent_list lists them.`);
  }

  private send(
    agentId: string,
    text: string,
    options: { followUp?: boolean; cancelPrompts?: boolean },
  ): Promise<Delivery> {
    return this.deps.agents.send(agentId, text, undefined, options).catch((err) => {
      const lang = this.deps.lang();
      const message =
        err instanceof NoProviderError
          ? t(lang, 'agentErrorNoProvider')
          : friendlyAgentError(errorMessage(err), lang);
      this.deps.logger.warn('codemode delivery failed', { agentId, error: errorMessage(err) });
      if (agentId === ASSISTANT_AGENT_ID) {
        this.deps.conversation.setRunning(false);
        this.deps.conversation.addNotice('error', message);
        this.deps.conversation.setError(message);
      } else {
        this.deps.directory.setRunning(agentId, false);
        this.deps.directory.setError(agentId, message);
        this.deps.directory.sinkFor(agentId).addNotice('error', message);
      }
      throw err;
    });
  }

  private track(promise: Promise<unknown>): void {
    const tracked = promise.then(
      () => {},
      () => {},
    );
    const entry = tracked.finally(() => this.deliveries.delete(entry));
    this.deliveries.add(entry);
  }

  /** Waits for background deliveries (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.deliveries.size) await Promise.allSettled([...this.deliveries]);
  }

  // --- lifecycle hooks -----------------------------------------------------------------------

  /** AgentManager: a run of some codemode agent ended. */
  onRunEnd(agentId: string, result: RunResult): void {
    if (agentId === ASSISTANT_AGENT_ID || result.aborted) return;
    const record = this.deps.directory.get(agentId);
    if (record?.kind !== 'agent') return;
    this.deps.directory.setRunning(agentId, false);
    if (result.error) this.deps.directory.setError(agentId, result.error);
    const summary = clip(
      result.error ? `It failed: ${result.error}` : result.text || '(no report)',
      MAX_REPORT_CHARS,
    );
    const saved = this.savedDocuments(record.procedures, result.startedAt);
    const touched = record.procedures
      .slice(0, 5)
      .map((id) => this.deps.procedures.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p)
      .map(
        (p: Procedure) =>
          `${p.id} "${p.title}" (${p.status}${p.nextAction ? ` · next: ${p.nextAction.text}` : ''})`,
      );
    const primary = record.procedures[0]
      ? this.deps.procedures.get(record.procedures[0])
      : undefined;
    const header = `${AGENT_REPORT_PREFIX} ${record.id} "${record.status}"${touched.length ? ` · procedures: ${touched.join('; ')}` : ''}]`;
    const now = this.now();
    const row: ActivityItem = {
      id: this.deps.conversation.newItemId('a'),
      createdAt: now,
      type: 'activity',
      toolCallId: `report-${record.id}-${now}`,
      tool: REPORT_TOOL,
      args: {
        agentId: record.id,
        // The chat's chip names the work ("Novedades de «Renovar el DNI»"), not what it was doing.
        ...(primary ? { title: primary.title } : {}),
        ...(record.procedures[0] ? { procedureId: record.procedures[0] } : {}),
      },
      status: result.error ? 'error' : 'done',
      summary,
      finishedAt: now,
    };
    this.deps.conversation.upsertItem(row);
    this.track(this.send(ASSISTANT_AGENT_ID, `${header}\n${summary}${saved}`, { followUp: true }));
  }

  private savedDocuments(procedures: string[], since: string | undefined): string {
    if (!since) return '';
    let documents: DocumentMeta[];
    try {
      documents = this.deps.documents();
    } catch {
      return '';
    }
    const saved = documents
      .filter((d) => d.procedureId && procedures.includes(d.procedureId) && d.createdAt >= since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 5)
      .map((d) => `"${d.name}"`);
    return saved.length ? `\nSaved documents: ${saved.join('; ')}` : '';
  }

  /** The app started: agents whose runs wait for the user start, and their hosts run them again. */
  resumeWaiting(): void {
    for (const run of this.deps.runs.list())
      if (run.status === 'waiting_user') this.onDetachedEvent(run);
  }

  /** RunService: the user acted on an interface no process runs: wake its agent. */
  onDetachedEvent(run: RunRecord): void {
    const agentId = run.agentId;
    if (this.waking.has(agentId)) return;
    this.waking.add(agentId);
    this.track(
      this.deps.agents
        .wake(agentId)
        .catch((err) => {
          this.deps.logger.warn('could not wake an agent to resume its run', {
            agentId,
            runId: run.id,
            error: errorMessage(err),
          });
        })
        .finally(() => this.waking.delete(agentId)),
    );
  }

  /** AgentManager: an agent's process ended (stopped, idle, crashed). */
  onAgentGone(agentId: string): void {
    const interrupted = this.deps.runs.detachAgent(agentId);
    if (interrupted.length)
      this.deps.logger.info('runs interrupted with their agent', {
        agentId,
        runs: interrupted.map((r) => r.id),
      });
    this.refreshRuns(agentId);
  }

  /** Whether the agent's process must stay up: it executes a run (one that waits for the user too). */
  keepAlive(agentId: string): boolean {
    return this.deps.runs.list().some((r) => r.agentId === agentId && this.deps.runs.isLive(r.id));
  }

  /** A run changed (it began or ended, an interface opened or closed): its agent's state in the meter. */
  onRunChanged(agentId: string): void {
    this.refreshRuns(agentId);
  }

  /**
   * The agent's runs in the meter: one waits for the user, or one works outside a turn (it ran
   * again after a restart).
   */
  private refreshRuns(agentId: string): void {
    if (agentId === ASSISTANT_AGENT_ID || !this.deps.directory.has(agentId)) return;
    const runs = this.deps.runs.list().filter((r) => r.agentId === agentId);
    this.deps.directory.setWaitingUser(
      agentId,
      runs.some((r) => r.status === 'waiting_user'),
    );
    this.deps.directory.setCodemodeRunning(
      agentId,
      runs.some((r) => r.status === 'running' && this.deps.runs.isLive(r.id)),
    );
  }
}

/** A run as its agent reads it: its id and its title. */
function name(run: RunRecord): string {
  return `${run.id}${run.title ? ` (${run.title})` : ''}`;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\n{3,}/g, '\n\n').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}
