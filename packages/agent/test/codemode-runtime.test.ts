import assert from 'node:assert';
import { UI_FAILED, UI_RENAMED } from '@sa/shared';
import { describe, expect, it } from 'vitest';
import { HostOpError } from '../src/codemode/run';
import { findNode, handlerOf, MemoryStore, startRun, until } from './helpers/codemode';

describe('codemode runtime', () => {
  it('runs a module and returns main’s value as JSON', async () => {
    const { done, calls } = startRun(`
      export async function main(api) {
        const answer = await api.search({ mode: 'fast', prompt: '¿Modelo 100?' });
        console.log('got', answer.echo);
        return { answer, n: [1, 2, 3].map((x) => x * 2) };
      }
    `);
    const outcome = await done;
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    expect(JSON.parse(outcome.value ?? '')).toEqual({
      answer: { echo: 'search', args: { mode: 'fast', prompt: '¿Modelo 100?' } },
      n: [2, 4, 6],
    });
    expect(outcome.logs).toEqual(['got search']);
    expect(calls).toEqual([{ op: 'search', args: { mode: 'fast', prompt: '¿Modelo 100?' } }]);
  });

  it('reports syntax errors with the line', async () => {
    const outcome = await startRun('export async function main(api) {\n  return (\n}').done;
    expect(outcome).toMatchObject({ status: 'failed', code: 'syntax' });
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/SyntaxError/);
    const extra = await startRun(
      'export async function main(api) {\n  const a = [1, 2]];\n  return a;\n}',
    ).done;
    expect(extra.status === 'failed' && extra.error).toBe(
      'SyntaxError: Unexpected token, expected ";" (2:19), at the ▶ in: main(api) { const a = [1, 2]▶]; return a; }',
    );
    const open = await startRun('export async function main(api) {\n  return 1;\n').done;
    expect(open.status === 'failed' && open.error).toBe(
      'SyntaxError: Unexpected token (3:1), at the end of the module.',
    );
  });

  it('accepts TypeScript syntax and strips it: models copy `main(api: Api)` from the declarations', async () => {
    const outcome = await startRun(`
      import { Button } from '@spainassist/ui';
      interface Row { n: number }
      type Label = string;
      function Ok({ label }: { label: Label }) {
        return <Button type="primary">{label}</Button>;
      }
      export async function main(api: Api): Promise<Row> {
        const n: number = 2;
        const row = { n } as Row;
        const id = <T,>(v: T): T => v;
        return id<Row>(row);
      }
    `).done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({ n: 2 });
  });

  it('keeps the source line numbers in errors when it strips TypeScript', async () => {
    const outcome = await startRun(
      [
        'interface Row {',
        '  n: number;',
        '}',
        'export async function main(api: Api) {',
        '  const n: number = 1;',
        "  throw new Error('boom ' + (n as number));",
        '}',
      ].join('\n'),
    ).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/module\.js:6/);
    const syntax = await startRun(
      'type A = number;\nexport async function main(api: Api) {\n  return (\n}',
    ).done;
    expect(syntax).toMatchObject({
      status: 'failed',
      code: 'syntax',
      error: expect.stringMatching(/\(4:\d+\)/),
    });
  });

  it('passes host errors to the module as CodemodeError with code and effect', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        try { await api.vault.read(); } catch (e) {
          return { name: e.name, code: e.code, effect: e.effect, op: e.op, retryable: e.retryable, message: e.message };
        }
      }`,
      {
        call: async () => {
          throw new HostOpError('policy_denied', 'No.', 'not_started', false);
        },
      },
    ).done;
    expect(outcome.status).toBe('succeeded');
    if (outcome.status === 'succeeded')
      expect(JSON.parse(outcome.value ?? '')).toEqual({
        name: 'CodemodeError',
        code: 'policy_denied',
        effect: 'not_started',
        op: 'vault.read',
        retryable: false,
        message: 'No.',
      });
  });

  it('points a failed host call at the line of the module that made it, even after a wait', async () => {
    let clicks = 0;
    const outcome = await startRun(
      [
        'export async function main(api) {',
        '  const page = await api.browser.currentPage();',
        "  await page.getByRole('button', { name: 'Uno' }).click();",
        "  await page.getByRole('button', { name: 'Dos' }).click();",
        '}',
      ].join('\n'),
      {
        procedures: ['p_1'],
        call: async (op) => {
          if (op !== 'browser.click' || ++clicks < 2) return {};
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new HostOpError('browser_error', 'matches 2 elements', 'not_started', false);
        },
      },
    ).done;
    assert(outcome.status === 'failed', 'the second click fails the run');
    expect(outcome.error).toMatch(
      /^CodemodeError \[browser_error in browser.click\]: matches 2 elements\n\s*at main \(module\.js:4:/,
    );
    expect(outcome.error).not.toMatch(/kernel\.js|module\.js:3/);
  });

  it("answers the page's dialog that stopped a click, without repeating the click", async () => {
    const { done, calls } = startRun(
      `
      export async function main(api) {
        const page = await api.browser.currentPage();
        try {
          await page.getByRole('button', { name: 'Enviar' }).click();
        } catch (e) {
          if (e.code !== 'page_dialog') throw e;
          const open = await page.dialog.current();
          await page.dialog.accept();
          return { code: e.code, open };
        }
      }
    `,
      {
        procedures: ['p_1'],
        call: async (op) => {
          if (op === 'browser.click')
            throw new HostOpError('page_dialog', 'The click was done, and then…', 'applied', false);
          if (op === 'browser.dialog')
            return { type: 'alert', message: 'Debe leer las condiciones', tab: 0 };
          return {};
        },
      },
    );
    const outcome = await done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      code: 'page_dialog',
      open: { type: 'alert', message: 'Debe leer las condiciones', tab: 0 },
    });
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      ['browser.click', expect.anything()],
      ['browser.dialog', { procedureId: 'p_1' }],
      ['browser.answerDialog', { procedureId: 'p_1', accept: true }],
    ]);
  });

  it('signs a document only with the credential the module names', async () => {
    const { done, calls } = startRun(`
      export async function main(api) {
        const signed = await api.documents.sign('Contrato.pdf', { credentialId: 'c_1' });
        try { await api.documents.sign('Contrato.pdf'); } catch (e) {
          return { signed: signed.args, refused: e.code + ': ' + e.message };
        }
      }
    `);
    const outcome = await done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      signed: { name: 'Contrato.pdf', credentialId: 'c_1' },
      refused: expect.stringMatching(/^bad_request: api.documents.sign needs credentialId/),
    });
    expect(calls.map((c) => c.op)).toEqual(['documents.sign']);
  });

  it('memoizes by key: a resumed run reuses stored values and skips the work', async () => {
    const source = `export async function main(api) {
      const offices = await api.state.memo('offices', () => api.search('oficinas'));
      const again = await api.state.memo('offices', () => { throw new Error('never'); });
      return { offices, same: JSON.stringify(offices) === JSON.stringify(again) };
    }`;
    const first = startRun(source);
    const one = await first.done;
    expect(one.status).toBe('succeeded');
    expect(first.calls.map((c) => c.op)).toEqual(['search']);
    expect(first.store.state.memo.offices).toBeDefined();

    const second = startRun(source, { store: first.store });
    const two = await second.done;
    expect(second.calls).toEqual([]);
    expect(two.status === 'succeeded' && two.value).toEqual(
      one.status === 'succeeded' && one.value,
    );
  });

  it('dedupes concurrent memo calls and keeps Promise.all replay-safe', async () => {
    let n = 0;
    const source = `export async function main(api) {
      const [a, b, c] = await Promise.all([
        api.state.memo('x', () => api.search('x')),
        api.state.memo('x', () => api.search('x')),
        api.state.memo('y', () => api.search('y')),
      ]);
      return [a.n, b.n, c.n];
    }`;
    const first = startRun(source, { call: async () => ({ n: ++n }) });
    const one = await first.done;
    expect(one.status === 'succeeded' && JSON.parse(one.value ?? '')).toEqual([1, 1, 2]);
    // Completion order changes on replay (y first); keys, not positions, decide.
    const second = startRun(source, { store: first.store, call: async () => ({ n: ++n }) });
    const two = await second.done;
    expect(two.status === 'succeeded' && JSON.parse(two.value ?? '')).toEqual([1, 1, 2]);
    expect(n).toBe(2);
  });

  describe('state keys', () => {
    // Keys models built from page text, refused by earlier versions.
    const pageTextKeys = [
      'dni-open-justificante-santa-engracia-Imprimir en PDF',
      'dir-https://www.dgt.es/conoce-la-dgt/donde-estamos/',
      'adjunto-Contrato de compraventa del Peugeot.jpeg',
    ];
    const oldStyleKey = 'cita-previa.dni:v2_1';
    const keys = [...pageTextKeys, oldStyleKey, 'ñandú 🦤', '__proto__', '~x', 'x'];
    const memoizeAll = `export async function main(api) {
      const keys = ${JSON.stringify(keys)};
      const values = [];
      for (const key of keys) values.push(await api.state.memo(key, () => api.search(key)));
      return { values: values.map((v) => v.args.prompt), keys: api.state.keys() };
    }`;

    it('accepts any string as a key, and a later run finds every value by it', async () => {
      const first = startRun(memoizeAll);
      const one = await first.done;
      expect(one.status === 'succeeded' && JSON.parse(one.value ?? '')).toEqual({
        values: keys,
        keys,
      });

      const second = startRun(memoizeAll, { store: first.store });
      const two = await second.done;
      expect(second.calls).toEqual([]);
      expect(two.status === 'succeeded' && two.value).toEqual(
        one.status === 'succeeded' && one.value,
      );
    });

    it('stores an old-style key as itself, and keeps keys a plain object can’t hold apart', async () => {
      const { store, done } = startRun(memoizeAll);
      await done;
      expect(Object.keys(store.state.memo)).toEqual([
        ...pageTextKeys,
        oldStyleKey,
        'ñandú 🦤',
        '~__proto__',
        '~~x',
        'x',
      ]);
    });

    it('refuses a key that is not a string, empty or longer than 2000 characters', async () => {
      const outcome = await startRun(`export async function main(api) {
        const refusals = [];
        for (const key of [42, '', 'a'.repeat(2001)]) {
          try { api.state.get(key); } catch (e) { refusals.push(e.message); }
        }
        return refusals;
      }`).done;
      expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual([
        'state.get key must be a non-empty string of at most 2000 characters, got number.',
        'state.get key must be a non-empty string of at most 2000 characters, got one of 0.',
        'state.get key must be a non-empty string of at most 2000 characters, got one of 2001.',
      ]);
    });

    it('accepts any string as an interface key and a durable name, and a later run reuses the answer', async () => {
      const source = `
        import { Form, TextField, Actions, Button } from '@spainassist/ui';
        export async function main(api) {
          return api.ui.present('__proto__', () => {
            const [date, setDate] = api.ui.useDurableState('Fecha de la cita', '');
            return <Form><TextField label="Fecha" value={date} onChange={setDate} /><Actions><Button onClick={() => api.ui.close(date)}>OK</Button></Actions></Form>;
          });
        }`;
      const first = startRun(source);
      await until(() => first.store.trees.has('~__proto__'));
      const shown = first.store.trees.get('~__proto__');
      first.run.dispatch('~__proto__', {
        handler: handlerOf(findNode(shown?.tree, 'TextField'), 'onChange'),
        rev: shown?.rev ?? 0,
        value: '3 de mayo',
      });
      await until(
        () => first.store.state.ui['~__proto__']?.durable?.['Fecha de la cita'] === '3 de mayo',
      );
      const updated = first.store.trees.get('~__proto__');
      first.run.dispatch('~__proto__', {
        handler: handlerOf(findNode(updated?.tree, 'Button'), 'onClick'),
        rev: updated?.rev ?? 0,
      });
      expect(await first.done).toMatchObject({ status: 'succeeded', value: '"3 de mayo"' });

      const second = startRun(source, { store: first.store });
      expect(await second.done).toMatchObject({ status: 'succeeded', value: '"3 de mayo"' });
      expect(first.store.log).toEqual(['open ~__proto__', 'close ~__proto__']);
    });
  });

  it('refuses values that would not survive a restart', async () => {
    const outcome = await startRun(`export async function main(api) {
      await api.state.memo('bad', async () => ({ f: () => 1 }));
    }`).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/JSON-serializable/);
  });

  it('accepts the same object in two places, and refuses a cycle', async () => {
    const shared = await startRun(`export async function main(api) {
      const docs = [{ name: 'EX-15' }];
      return { vault: { documents: docs }, documents: docs, first: docs[0] };
    }`).done;
    expect(shared.status === 'succeeded' && JSON.parse(shared.value ?? '')).toEqual({
      vault: { documents: [{ name: 'EX-15' }] },
      documents: [{ name: 'EX-15' }],
      first: { name: 'EX-15' },
    });

    const cycle = await startRun(`export async function main(api) {
      const a = { b: { c: {} } };
      a.b.c.a = a;
      return { sibling: {}, a };
    }`).done;
    expect(cycle.status).toBe('failed');
    if (cycle.status === 'failed') expect(cycle.error).toMatch(/must not contain cycles/);
  });

  it('presents an interface, re-renders on state changes and resolves on close', async () => {
    const started = startRun(`
      import { Form, TextField, Actions, Button } from '@spainassist/ui';
      function Income({ api }) {
        const [income, setIncome] = api.ui.useDurableState('income', '');
        return (
          <Form title="¿Cuánto ganaste en 2026?">
            <TextField label="Ingresos" value={income} onChange={setIncome} />
            <Actions>
              <Button type="primary" disabled={!income} onClick={() => api.ui.close({ income: Number(income) })}>Seguir</Button>
            </Actions>
          </Form>
        );
      }
      export async function main(api) {
        const answer = await api.ui.present('income', () => <Income api={api} />);
        return answer;
      }
    `);
    const { run, store } = started;
    await until(() => store.trees.has('income'));
    let tree = store.trees.get('income');
    const button = findNode(tree?.tree, 'Button', 'Seguir');
    expect(button?.props.disabled).toBe(true);
    expect(run.openUis()).toEqual(['income']);

    const field = findNode(tree?.tree, 'TextField');
    expect(
      run.dispatch('income', {
        handler: handlerOf(field, 'onChange'),
        rev: tree?.rev ?? 0,
        value: '21000',
      }),
    ).toBe('ok');
    await until(() => (store.trees.get('income')?.rev ?? 0) > (tree?.rev ?? 0));
    tree = store.trees.get('income');
    expect(findNode(tree?.tree, 'TextField')?.props.value).toBe('21000');
    expect(findNode(tree?.tree, 'Button', 'Seguir')?.props.disabled).toBe(false);
    expect(store.state.ui.income?.durable).toEqual({ income: '21000' });

    run.dispatch('income', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'Seguir'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      income: 21000,
    });
    expect(store.state.ui.income).toEqual({ status: 'closed', result: { income: 21000 } });
  });

  it('lets the render function given to present call hooks itself', async () => {
    const started = startRun(`
      import { Form, TextField, Actions, Button } from '@spainassist/ui';
      export async function main(api) {
        return api.ui.present('code', () => {
          const [code, setCode] = api.ui.useDurableState('code', '');
          return (
            <Form title="Código">
              <TextField label="Código" value={code} onChange={setCode} />
              <Actions><Button onClick={() => api.ui.close({ code })}>Seguir</Button></Actions>
            </Form>
          );
        });
      }
    `);
    const { run, store } = started;
    await until(() => store.trees.has('code'));
    let tree = store.trees.get('code');
    run.dispatch('code', {
      handler: handlerOf(findNode(tree?.tree, 'TextField'), 'onChange'),
      rev: tree?.rev ?? 0,
      value: 'X7K2',
    });
    await until(() => (store.trees.get('code')?.rev ?? 0) > (tree?.rev ?? 0));
    tree = store.trees.get('code');
    run.dispatch('code', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'Seguir'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      code: 'X7K2',
    });
  });

  it('logs what main says when an interface closes (answers Mis datos refused)', async () => {
    const store = new MemoryStore();
    store.closeNote = 'Mis datos did not save: dniExpiry (invalid_date).';
    const started = startRun(
      `
      import { Form, Actions, Button } from '@spainassist/ui';
      export async function main(api) {
        return api.ui.present('datos', () => (
          <Form title="Datos"><Actions><Button onClick={() => api.ui.close('ok')}>Seguir</Button></Actions></Form>
        ));
      }
    `,
      { store },
    );
    await until(() => store.trees.has('datos'));
    const tree = store.trees.get('datos');
    started.run.dispatch('datos', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'Seguir'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    const outcome = await started.done;
    expect(outcome.status).toBe('succeeded');
    expect(outcome.logs).toEqual(['Mis datos did not save: dniExpiry (invalid_date).']);
  });

  it('logs the note the user left on an action, even when the module drops it', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        const r = await api.user.requestAction({ kind: 'captcha', title: 'Escribe el código', message: 'Mira la imagen' });
        return { captcha: r.done };
      }`,
      { call: async () => ({ done: false, note: 'X7K2' }) },
    ).done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      captcha: false,
    });
    expect(outcome.logs).toEqual(['[user] On "Escribe el código" the user noted: X7K2']);
  });

  it('resumes an open interface after a restart with its durable state, and reuses closed ones', async () => {
    const source = `
      import { Form, Choice, Actions, Button } from '@spainassist/ui';
      function Pick({ api, k }) {
        const [v, setV] = api.ui.useDurableState('v', 'a');
        return <Form><Choice options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} value={v} onChange={setV} /><Actions><Button onClick={() => api.ui.close(k + ':' + v)}>OK</Button></Actions></Form>;
      }
      export async function main(api) {
        const first = await api.ui.present('first', () => <Pick api={api} k="first" />);
        const second = await api.ui.present('second', () => <Pick api={api} k="second" />);
        return [first, second];
      }`;
    const one = startRun(source);
    await until(() => one.store.trees.has('first'));
    const t1 = one.store.trees.get('first');
    one.run.dispatch('first', {
      handler: handlerOf(findNode(t1?.tree, 'Button'), 'onClick'),
      rev: t1?.rev ?? 0,
    });
    await until(() => one.store.trees.has('second'));
    const t2 = one.store.trees.get('second');
    one.run.dispatch('second', {
      handler: handlerOf(findNode(t2?.tree, 'Choice'), 'onChange'),
      rev: t2?.rev ?? 0,
      value: 'b',
    });
    await until(() => one.store.state.ui.second?.durable?.v === 'b');
    // The app quits while "second" is open.
    one.run.cancel('App quit');
    expect((await one.done).status).toBe('cancelled');

    const restored = new MemoryStore();
    restored.state = one.store.snapshot();
    const two = startRun(source, { store: restored });
    await until(() => restored.trees.has('second'));
    const t3 = restored.trees.get('second');
    expect(findNode(t3?.tree, 'Choice')?.props.value).toBe('b');
    expect(restored.log).not.toContain('open first');
    two.run.dispatch('second', {
      handler: handlerOf(findNode(t3?.tree, 'Button'), 'onClick'),
      rev: t3?.rev ?? 0,
    });
    const outcome = await two.done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual([
      'first:a',
      'second:b',
    ]);
  });

  it('refuses an interface that shows nothing, at the line that presented it', async () => {
    const started = startRun(`
      export async function main(api) {
        await api.ui.present('empty', () => null);
      }`);
    const outcome = await started.done;
    expect(started.store.trees.has('empty')).toBe(false);
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/showed nothing/);
  });

  /** Presents `jsx` and returns the run's error; the user never sees the interface. */
  async function presentError(jsx: string): Promise<string> {
    const started = startRun(`
      export async function main(api) {
        await api.ui.present('form', () => ${jsx});
      }`);
    const outcome = await started.done;
    expect(started.store.trees.has('form')).toBe(false);
    expect(outcome.status).toBe('failed');
    return outcome.status === 'failed' ? outcome.error : '';
  }

  it('refuses an interface the user cannot submit: one <Actions> with a Button, each with onClick', async () => {
    const slot =
      '<Appointment slots={["2026-10-19T09:00"]} value="" onChange={(v) => api.ui.close(v)} />';
    expect(await presentError(`<Form>${slot}</Form>`)).toMatch(/exactly one <Actions>.*found 0/);
    expect(await presentError(`<Form>${slot}<Actions></Actions></Form>`)).toMatch(
      /found 1 <Actions>, 0 Button/,
    );
    const ok = '<Actions><Button onClick={() => api.ui.close(1)}>OK</Button></Actions>';
    expect(await presentError(`<Form>${ok}${ok}</Form>`)).toMatch(/found 2 <Actions>/);
    expect(
      await presentError(
        '<Form><Actions><Button type="primary">Continuar</Button></Actions></Form>',
      ),
    ).toMatch(/the Button "Continuar" has no onClick/);
  });

  it('reads a null prop as a prop left out: value={null} is "nothing chosen yet"', async () => {
    const started = startRun(`
      import { Actions, Button, Choice, Form } from '@spainassist/ui';
      export async function main(api) {
        return api.ui.present('pago', () => (
          <Form title="Pago">
            <Choice label="Forma" options={[{ value: 'tarjeta', label: 'Tarjeta' }]} value={null} help={null} onChange={(v) => api.ui.close(v)} />
            <Actions><Button onClick={() => api.ui.close(null)}>Cancelar</Button></Actions>
          </Form>
        ));
      }`);
    await until(() => started.store.trees.has('pago'));
    const tree = started.store.trees.get('pago');
    expect(Object.keys(findNode(tree?.tree, 'Choice')?.props ?? {})).toEqual([
      'label',
      'options',
      'onChange',
    ]);
    started.run.dispatch('pago', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'Cancelar'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    await started.done;
  });

  it('refuses a handler that does nothing, which would drop what the user does', async () => {
    const ok = '<Actions><Button onClick={() => api.ui.close(1)}>OK</Button></Actions>';
    for (const empty of [
      '() => {}',
      '(v) => { /* later */ }',
      'async () => {}',
      'function () {}',
    ]) {
      expect(
        await presentError(
          `<Form><TextField label="Nombre" value="" onChange={${empty}} />${ok}</Form>`,
        ),
      ).toMatch(/<TextField> onChange does nothing/);
    }
    expect(
      await presentError(
        '<Form><Actions><Button onClick={() => {}}>Continuar</Button></Actions></Form>',
      ),
    ).toMatch(/<Button> onClick does nothing/);
  });

  it('refuses an input with no onChange, unless it is disabled', async () => {
    const ok = '<Actions><Button onClick={() => api.ui.close(1)}>OK</Button></Actions>';
    const options = '[{ value: "si", label: "Sí" }]';
    expect(await presentError(`<Form><Choice options={${options}} />${ok}</Form>`)).toMatch(
      /<Choice> has no onChange: the user's input would be lost\. Store it \(onChange=\{setValue\}\)\./,
    );
    const shown = startRun(`
      export async function main(api) {
        return api.ui.present('form', () => <Form><TextField label="NIE" value="Y1234567X" disabled />${ok}</Form>);
      }`);
    await until(() => shown.store.trees.has('form'));
    const tree = shown.store.trees.get('form');
    shown.run.dispatch('form', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'OK'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    expect((await shown.done).status).toBe('succeeded');
  });

  it('fails the run when a handler throws, so the agent sees the bug', async () => {
    const started = startRun(`
      import { Actions, Button } from '@spainassist/ui';
      export async function main(api) {
        await api.ui.present('x', () => <Actions><Button onClick={() => { throw new Error('boom'); }}>Go</Button></Actions>);
      }`);
    await until(() => started.store.trees.has('x'));
    const t = started.store.trees.get('x');
    started.run.dispatch('x', {
      handler: handlerOf(findNode(t?.tree, 'Button'), 'onClick'),
      rev: t?.rev ?? 0,
    });
    const outcome = await started.done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/boom/);
  });

  it('throws at the line that presented an interface the app could not draw', async () => {
    const started = startRun(`
      import { Actions, Button } from '@spainassist/ui';
      export async function main(api) {
        try {
          await api.ui.present('x', () => <Actions><Button onClick={() => api.ui.close(1)}>Go</Button></Actions>);
        } catch (e) {
          return { code: e.code, message: e.message };
        }
      }`);
    await until(() => started.store.trees.has('x'));
    expect(
      started.run.dispatch('x', {
        handler: UI_FAILED,
        rev: started.store.trees.get('x')?.rev ?? 0,
        value: 'The interface "x" could not be shown: boom',
      }),
    ).toBe('ok');
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      code: 'bad_request',
      message: 'The interface "x" could not be shown: boom',
    });
  });

  it('points an uncaught failure of an interface at the line that presented it', async () => {
    const started = startRun(
      [
        "import { Actions, Button } from '@spainassist/ui';",
        'export async function main(api) {',
        "  await api.ui.present('x', () => <Actions><Button onClick={() => api.ui.close(1)}>Go</Button></Actions>);",
        '}',
      ].join('\n'),
    );
    await until(() => started.store.trees.has('x'));
    started.run.dispatch('x', { handler: UI_FAILED, rev: 1, value: 'could not be shown' });
    const outcome = await started.done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') {
      expect(outcome.error).toMatch(
        /^CodemodeError \[bad_request in ui.present\]: could not be shown/,
      );
      expect(outcome.error).toMatch(/module\.js:3/);
    }
  });

  it('draws components and hooks a module forgot to import', async () => {
    const started = startRun(`
      export async function main(api) {
        return api.ui.present('code', () => {
          const [code] = useDurableState('code', 'X7K2');
          return (
            <Form title="Código">
              <Actions><Button onClick={() => api.ui.close({ code })}>Seguir</Button></Actions>
            </Form>
          );
        });
      }
    `);
    const { run, store } = started;
    await until(() => store.trees.has('code'));
    const tree = store.trees.get('code');
    run.dispatch('code', {
      handler: handlerOf(findNode(tree?.tree, 'Button', 'Seguir'), 'onClick'),
      rev: tree?.rev ?? 0,
    });
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      code: 'X7K2',
    });
  });

  it('rejects unknown components with the list of real ones', async () => {
    const outcome = await startRun(`
      export async function main(api) {
        await api.ui.present('x', () => __sa_h('Marquee', null, 'hi'));
      }`).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed')
      expect(outcome.error).toMatch(/Unknown component "Marquee".*TextField/);
  });

  // A module that forgets an import reaches a component through the global the kernel defines,
  // but only when the sandbox has no global of that name: <Map> without an import was the Map
  // constructor ("must be called with new"). So no current name may clash. DOM names (Text,
  // Option, Image…) don't count: QuickJS has no DOM, so the DOM's Text can't shadow <Text>.
  it('gives a module every component and hook it forgot to import, none shadowed by a global', async () => {
    const shadowed = (await uiExports()).filter((name) => !name.global).map((name) => name.name);
    expect(shadowed).toEqual([]);
  });

  it('names no component or hook like a global a JavaScript engine defines', async () => {
    // Node's globals: every ECMAScript built-in and the web APIs a sandbox may gain (URL, Event, Blob…).
    const engine = new Set(Object.getOwnPropertyNames(globalThis));
    const clashing = (await uiExports())
      .filter((name) => engine.has(name.name))
      .map((name) => name.name);
    expect(clashing).toEqual([]);
  });

  it('still draws an old name the saved source of a waiting run imports', async () => {
    const started = startRun(`
      import { Form, Map as MapPicker, Actions, Button } from "@spainassist/ui";
      export async function main(api) {
        await api.ui.present('office', () => (
          <Form>
            <MapPicker options={[{ value: 'a', label: 'A', address: 'Calle Mayor 1, Madrid' }]} value="a" onChange={(value) => api.ui.close(value)} />
            <Actions><Button onClick={() => api.ui.close('a')}>OK</Button></Actions>
          </Form>
        ));
      }
    `);
    await until(() => started.store.trees.has('office'));
    expect(findNode(started.store.trees.get('office')?.tree, 'PlacePicker')).toBeTruthy();
    started.run.cancel();
  });

  it('stops endless loops between waits', async () => {
    const outcome = await startRun('export async function main() { for (;;) {} }', {
      limits: { sliceMs: 200 },
    }).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/endless loop/);
  });

  it('stops an async loop that restarts itself whenever it is interrupted', async () => {
    // Each interruption only rejects the current async function; its catch starts it again in
    // the same batch of jobs, which then never ended and froze the agent's process for good.
    const outcome = await startRun(
      `export async function main() {
        function loop() { return (async () => { for (;;) await null; })().catch(loop); }
        loop();
        await new Promise(() => {});
      }`,
      { limits: { sliceMs: 200 } },
    ).done;
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') expect(outcome.error).toMatch(/endless loop/);
  });

  it('fails the run, not the process, when module code breaks what the kernel calls', async () => {
    // Module code shares the kernel's realm: here dispatch's own lookup throws a Promise.
    const started = startRun(`export async function main() {
      const get = Map.prototype.get;
      Map.prototype.get = function (k) {
        if (k === 'boom') throw new Promise(() => {});
        return get.call(this, k);
      };
      await new Promise(() => {});
    }`);
    await new Promise((r) => setTimeout(r, 50));
    expect(started.run.dispatch('boom', { handler: 'h', rev: 0 })).toBe('closed');
    expect(await started.done).toMatchObject({ status: 'failed', code: 'handler' });
  });

  it('fails the run, not the process, when a host result no longer fits its memory', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        const keep = [];
        try { for (;;) keep.push('x'.repeat(1 << 20) + keep.length); } catch {}
        const big = await api.search('x');
        return big.length + keep.length;
      }`,
      { call: async () => 'y'.repeat(400_000) },
    ).done;
    expect(outcome.status).toBe('failed');
  });

  it('runs at most 10 host operations at once, whatever Promise.all or allSettled asks for', async () => {
    let active = 0;
    let peak = 0;
    const outcome = await startRun(
      `export async function main(api) {
        const searches = (from) => [0, 1, 2, 3, 4, 5].map((n) => api.search('q' + (from + n)));
        const [values, settled] = await Promise.all([
          Promise.all(searches(0)),
          Promise.allSettled([...searches(6), Promise.reject(new Error('nope'))]),
          Promise.all(searches(12)),
        ]);
        return { values: values.length, settled: settled.map((r) => r.status) };
      }`,
      {
        call: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
          return 'ok';
        },
      },
    ).done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual({
      values: 6,
      settled: [
        'fulfilled',
        'fulfilled',
        'fulfilled',
        'fulfilled',
        'fulfilled',
        'fulfilled',
        'rejected',
      ],
    });
    expect(peak).toBe(10);
  });

  it('says how to keep a file when a module reads a fetched response as binary', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        const r = await api.fetch('https://sede.example.gob.es/modelo.pdf');
        return (await r.arrayBuffer()).byteLength;
      }`,
      { call: async () => ({ status: 200, text: '%PDF-1.7' }) },
    ).done;
    expect(outcome.status === 'failed' && outcome.error).toContain(
      'api.fetch reads text and JSON. To keep a file: r = await page.goto(url), then api.documents.saveDownload(r.downloads[0].downloadId, name).',
    );
  });

  it('never guesses a locator from a label given where a ref goes', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        await page.loginClave({ username: 'DNI o NIE', password: 'e7' });
      }`,
      { procedures: ['p_1'] },
    );
    const outcome = await started.done;
    expect(outcome.status === 'failed' && outcome.error).toContain(
      '"DNI o NIE" is not a ref: pass a locator, e.g. page.getByLabel("DNI o NIE"), or a ref from page.snapshot().',
    );
    expect(started.calls).toEqual([]);
  });

  it('builds Playwright-shaped locators and sends them as data', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        await page.goto('https://sede.example.gob.es');
        await page.getByRole('combobox', { name: 'Oficina' }).selectOption('Madrid');
        const n = await page.locator('table.citas').getByRole('row').filter({ hasText: 'Libre' }).count();
        await page.ref('e12').click();
        await page.fillFromVault(page.getByLabel('NIF'), 'nif');
        return n;
      }`,
      { procedures: ['p_1'], call: async (op) => (op === 'browser.count' ? 3 : {}) },
    );
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && outcome.value).toBe('3');
    expect(started.calls).toEqual([
      {
        op: 'browser.goto',
        args: { procedureId: 'p_1', url: 'https://sede.example.gob.es', newTab: false },
      },
      {
        op: 'browser.selectOption',
        args: {
          procedureId: 'p_1',
          target: [['getByRole', 'combobox', { name: 'Oficina' }]],
          values: ['Madrid'],
        },
      },
      {
        op: 'browser.count',
        args: {
          procedureId: 'p_1',
          target: [
            ['locator', 'table.citas', null],
            ['getByRole', 'row', null],
            ['filter', { hasText: 'Libre' }],
          ],
        },
      },
      {
        op: 'browser.click',
        args: { procedureId: 'p_1', target: [['ref', 'e12']], options: null },
      },
      {
        op: 'browser.fillFromVault',
        args: {
          procedureId: 'p_1',
          target: [['getByLabel', 'NIF', null]],
          key: 'nif',
          submit: false,
        },
      },
    ]);
  });

  it('sends a locator inside a locator (has, and, frames) as a chain of its own', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        const card = page.getByRole('listitem').filter({ has: page.getByRole('img', { name: 'Ciudadano' }) });
        await card.and(page.getByText('Particular')).count();
        await page.frameLocator('iframe').getByRole('button').count();
        try { await page.getByRole('combobox').selectOption({ index: 2 }); } catch (e) { return e.message; }
      }`,
      { procedures: ['p_1'], call: async () => 1 },
    );
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && outcome.value).toContain('by its label or its value');
    expect(started.calls.map((c) => (c.args as { target: unknown }).target)).toEqual([
      [
        ['getByRole', 'listitem', null],
        ['filter', { has: [['getByRole', 'img', { name: 'Ciudadano' }]] }],
        ['and', [['getByText', 'Particular', null]]],
      ],
      [
        ['frameLocator', 'iframe'],
        ['getByRole', 'button', null],
      ],
    ]);
  });

  it('drags, drops and pictures elements, and takes dropped files only by document name', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        const zone = page.locator('#zona');
        await page.getByText('Contrato').dragTo(zone);
        await zone.drop({ files: 'Contrato.pdf', data: { 'text/plain': 'hola' } });
        await zone.screenshot();
        await page.goForward();
        try { await zone.drop({ files: { name: 'a.txt', mimeType: 'text/plain', buffer: 'x' } }); } catch (e) { return e.message; }
      }`,
      { procedures: ['p_1'], call: async () => ({}) },
    );
    const outcome = await started.done;
    expect(outcome.status === 'succeeded' && outcome.value).toContain('names of saved documents');
    const zone = [['locator', '#zona', null]];
    expect(
      started.calls.map(({ op, args }) => ({ op, ...(args as object), procedureId: undefined })),
    ).toEqual([
      {
        op: 'browser.dragTo',
        target: [['getByText', 'Contrato', null]],
        options: null,
        other: zone,
      },
      {
        op: 'browser.drop',
        target: zone,
        documents: ['Contrato.pdf'],
        data: { 'text/plain': 'hola' },
      },
      { op: 'browser.screenshot', target: zone },
      { op: 'browser.goForward' },
    ]);
  });

  it('sends page.evaluate functions as they were written, ?. and ?? included', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        return page.evaluate(() => document.querySelector('h1')?.textContent ?? '');
      }`,
      { procedures: ['p_1'], call: async () => 'ok' },
    );
    expect((await started.done).status).toBe('succeeded');
    expect(JSON.stringify(started.calls)).toContain(
      "document.querySelector('h1')?.textContent ?? ''",
    );
  });

  it('has one snapshot: ariaSnapshot() says to use page.snapshot() and reaches no host', async () => {
    const started = startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        const errors = [];
        for (const look of [() => page.ariaSnapshot(), () => page.getByRole('table').ariaSnapshot()]) {
          try { await look(); } catch (e) { errors.push(e.code + ': ' + e.message); }
        }
        return errors;
      }`,
      { procedures: ['p_1'] },
    );
    const outcome = await started.done;
    expect(outcome.status).toBe('succeeded');
    const errors = JSON.parse(outcome.status === 'succeeded' ? (outcome.value ?? '[]') : '[]');
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toMatch(/^bad_request: .*use page\.snapshot\(\)/);
    expect(started.calls).toEqual([]);
  });

  describe('page.withCertificate', () => {
    /** Runs `body` with a page, a host that opens block "b_1", and the ops it called. */
    async function withPage(body: string) {
      const started = startRun(
        `export async function main(api) {
          const page = await api.browser.currentPage();
          ${body}
        }`,
        {
          procedures: ['p_1'],
          call: async (op) => (op === 'browser.useCertificate' ? { blockId: 'b_1' } : 'ok'),
        },
      );
      return { outcome: await started.done, ops: started.calls.map((c) => c.op) };
    }

    it('opens the block, runs it, then ends it and returns its value', async () => {
      const { outcome, ops } = await withPage(
        `return page.withCertificate({ credentialId: 'c_1' }, () => page.getByRole('button').click());`,
      );
      expect(outcome.status === 'succeeded' && outcome.value).toBe('"ok"');
      expect(ops).toEqual(['browser.useCertificate', 'browser.click', 'browser.endCertificate']);
    });

    it('ends the block when it throws, and rethrows', async () => {
      const { outcome, ops } = await withPage(
        `await page.withCertificate({ credentialId: 'c_1' }, async () => { throw new Error('no button'); });`,
      );
      expect(outcome.status === 'failed' && outcome.error).toMatch(/no button/);
      expect(ops).toEqual(['browser.useCertificate', 'browser.endCertificate']);
    });

    it('needs the credential and the block, and says useCertificate is gone', async () => {
      const { outcome, ops } = await withPage(
        `const errors = [];
        const click = () => page.getByRole('button').click();
        for (const use of [() => page.withCertificate(click), () => page.withCertificate({}, click), () => page.withCertificate({ credentialId: 'c_1' }), () => page.useCertificate({ credentialId: 'c_1' })]) {
          try { await use(); } catch (e) { errors.push(e.code + ': ' + e.message); }
        }
        return errors;`,
      );
      const errors = JSON.parse(outcome.status === 'succeeded' ? (outcome.value ?? '[]') : '[]');
      expect(errors).toEqual([
        expect.stringMatching(/^bad_request: page.withCertificate needs credentialId/),
        expect.stringMatching(/^bad_request: page.withCertificate needs credentialId/),
        expect.stringMatching(/^bad_request: page.withCertificate needs the block/),
        expect.stringMatching(/^bad_request: page.useCertificate\(\) is gone/),
      ]);
      expect(ops).toEqual([]);
    });
  });

  it('gives agents the browser, and no agents of their own', async () => {
    const agent = await startRun(
      `export async function main(api) {
        try { api.agents.start({}); } catch (e) { return [e.code, typeof api.browser.currentPage, 'subagents' in api]; }
      }`,
    ).done;
    expect(agent.status === 'succeeded' && JSON.parse(agent.value ?? '')).toEqual([
      'policy_denied',
      'function',
      false,
    ]);
  });

  it('names what api, pages and locators have when code uses what they lack', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        const page = await api.browser.currentPage();
        const errors = [];
        for (const f of [() => api.setContext({}), () => page.evaluateAll(() => 1), () => page.getByText('x').frobnicate(), () => api.waitForTimeout(500), () => api.procedures.update('p_1', {}), () => setTimeout(() => {}, 500)]) {
          try { f(); } catch (e) { errors.push(e.message); }
        }
        return errors;
      }`,
      { procedures: ['p_1'] },
    ).done;
    expect(outcome.status).toBe('succeeded');
    const errors: string[] = outcome.status === 'succeeded' ? JSON.parse(outcome.value ?? '') : [];
    expect(errors[0]).toMatch(/^api\.setContext does not exist\. api has: .*procedures/);
    expect(errors[1]).toMatch(
      /^page\.evaluateAll does not exist; locator\.evaluateAll does\. page has: .*evaluate/,
    );
    expect(errors[2]).toMatch(
      /^locator\.frobnicate does not exist\. locator has: .*pressSequentially/,
    );
    expect(errors[3]).toMatch(
      /^api\.waitForTimeout does not exist; page\.waitForTimeout does\. api has: /,
    );
    expect(errors[4]).toMatch(
      /^api\.procedures\.update does not exist\. api\.procedures has: .*getOrCreate/,
    );
    expect(errors[5]).toBe('setTimeout is not available: use await page.waitForTimeout(ms).');
  });

  it('has URL and URLSearchParams, and api.memo for api.state.memo', async () => {
    const outcome = await startRun(
      `export async function main(api) {
        const base = 'https://www.citapreviadnie.es/citaPreviaDni/SeleccionCita.action?oficina=x';
        const day = new URL('SeleccionCita.action?oficina=x&fecha=2026-10-19', base);
        const up = new URL('../inicio.html#arriba', base);
        const q = new URLSearchParams('a=1&b=dos%20tres');
        q.set('c', 'ñ');
        return [day.searchParams.get('fecha'), day.origin, up.href, q.get('b'), q.toString(), await api.memo('k', () => 7)];
      }`,
    ).done;
    expect(outcome.status === 'succeeded' && JSON.parse(outcome.value ?? '')).toEqual([
      '2026-10-19',
      'https://www.citapreviadnie.es',
      'https://www.citapreviadnie.es/inicio.html#arriba',
      'dos tres',
      'a=1&b=dos%20tres&c=%C3%B1',
      7,
    ]);
  });

  it('cancel aborts pending host operations', async () => {
    let aborted = false;
    const started = startRun('export async function main(api) { await api.search("slow"); }', {
      call: (_op, _args, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    await until(() => started.calls.length === 1);
    started.run.cancel('User changed plans');
    expect(await started.done).toMatchObject({ status: 'cancelled', reason: 'User changed plans' });
    expect(aborted).toBe(true);
  });
});

/**
 * The current names "@spainassist/ui" exports (old names of renamed components left out), each
 * with whether the bare global of that name in the sandbox is the same component or hook.
 */
async function uiExports(): Promise<{ name: string; global: boolean }[]> {
  const outcome = await startRun(`
    import * as ui from "@spainassist/ui";
    export async function main() {
      return Object.keys(ui)
        .filter((name) => name !== "default")
        .map((name) => ({ name, global: globalThis[name] === ui[name] }));
    }
  `).done;
  assert(outcome.status === 'succeeded', 'the module listing the exports ran');
  const names: { name: string; global: boolean }[] = JSON.parse(outcome.value ?? '');
  return names.filter((name) => !Object.hasOwn(UI_RENAMED, name.name));
}
