import {
  type CodemodeAgentInfo,
  DEFAULT_SETTINGS,
  emptyProcedure,
  type ProcedureListItem,
} from '@sa/shared';
import { Tooltip } from 'radix-ui';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ProcedureRow } from './ProcedureRow';

const { stores, plainStore } = vi.hoisted(() => ({
  stores: {
    app: {} as Record<string, unknown>,
    codemode: {} as Record<string, unknown>,
    vault: {} as Record<string, unknown>,
  },
  plainStore: (state: () => Record<string, unknown>) =>
    Object.assign((selector: (s: Record<string, unknown>) => unknown) => selector(state()), {
      getState: state,
    }),
}));

vi.mock('../../store/app', () => ({ useAppStore: plainStore(() => stores.app) }));
vi.mock('../../store/codemode', () => ({ useCodemodeStore: plainStore(() => stores.codemode) }));
vi.mock('../../store/vault', () => ({ useVaultStore: plainStore(() => stores.vault) }));

const NOW = '2026-10-21T08:00:00.000Z';
const RESEARCHING_LABEL = 'Buscando información oficial…';

function makeProcedure(overrides: Partial<ProcedureListItem> = {}): ProcedureListItem {
  return {
    ...emptyProcedure('p_ipsi', 'Pago del IPSI (Modelo 021)', NOW),
    runtime: { activity: 'idle', unread: false },
    ...overrides,
  };
}

function makeAgent(overrides: Partial<CodemodeAgentInfo> = {}): CodemodeAgentInfo {
  return {
    id: 'a_1',
    kind: 'agent',
    status: 'Preparando el modelo 021…',
    activity: 'working',
    procedures: ['p_ipsi'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function renderRow(procedure: ProcedureListItem, agents: CodemodeAgentInfo[] = []): string {
  stores.app = { settings: { ...DEFAULT_SETTINGS, language: 'es' }, focusedProcedure: null };
  stores.codemode = { agents: Object.fromEntries(agents.map((a) => [a.id, a])) };
  stores.vault = { overview: { documents: [] } };
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <ProcedureRow procedure={procedure} />
    </Tooltip.Provider>,
  );
}

describe('ProcedureRow researching indicator', () => {
  it('shows "Buscando información oficial…" while a codemode agent is actively working on it', () => {
    const html = renderRow(makeProcedure(), [makeAgent({ activity: 'working' })]);
    expect(html).toContain(RESEARCHING_LABEL);
    expect(html).toContain('aria-busy="true"');
  });

  it('hides the indicator when the agent opens a form (waiting_user)', () => {
    const html = renderRow(makeProcedure(), [makeAgent({ activity: 'waiting_user' })]);
    expect(html).not.toContain(RESEARCHING_LABEL);
    expect(html).not.toContain('aria-busy="true"');
  });

  it('hides the indicator when the agent turn ends normally (idle)', () => {
    const html = renderRow(makeProcedure(), [makeAgent({ activity: 'idle' })]);
    expect(html).not.toContain(RESEARCHING_LABEL);
  });

  it('hides the indicator when the agent turn ends with an error', () => {
    const html = renderRow(
      makeProcedure({ runtime: { activity: 'idle', unread: false, error: 'Network timeout' } }),
      [makeAgent({ activity: 'idle', error: 'Network timeout' })],
    );
    expect(html).not.toContain(RESEARCHING_LABEL);
  });

  it('hides the indicator when no agent is working on this procedure', () => {
    const html = renderRow(makeProcedure(), [
      makeAgent({ id: 'a_other', activity: 'working', procedures: ['p_other'] }),
    ]);
    expect(html).not.toContain(RESEARCHING_LABEL);
  });

  it('hides the indicator when the procedure already has facts or a summary', () => {
    const withFacts = renderRow(makeProcedure({ facts: [{ label: 'Modelo', value: '021' }] }), [
      makeAgent({ activity: 'working' }),
    ]);
    expect(withFacts).not.toContain(RESEARCHING_LABEL);
    expect(withFacts).toContain('021');

    const withSummary = renderRow(
      makeProcedure({ summary: 'Autoliquidación del IPSI en Ceuta.' }),
      [makeAgent({ activity: 'working' })],
    );
    expect(withSummary).not.toContain(RESEARCHING_LABEL);
    expect(withSummary).toContain('Autoliquidación del IPSI en Ceuta.');
  });

  it('hides the indicator when the procedure is done or cancelled', () => {
    const done = renderRow(makeProcedure({ status: 'done' }), [makeAgent({ activity: 'working' })]);
    const cancelled = renderRow(makeProcedure({ status: 'cancelled' }), [
      makeAgent({ activity: 'working' }),
    ]);
    expect(done).not.toContain(RESEARCHING_LABEL);
    expect(cancelled).not.toContain(RESEARCHING_LABEL);
  });

  it('shows the indicator when procedure runtime itself is working, and hides on needs_user', () => {
    const working = renderRow(
      makeProcedure({ runtime: { activity: 'working', unread: false } }),
      [],
    );
    const needsUser = renderRow(
      makeProcedure({ runtime: { activity: 'needs_user', unread: false } }),
      [],
    );
    expect(working).toContain(RESEARCHING_LABEL);
    expect(needsUser).not.toContain(RESEARCHING_LABEL);
  });
});
