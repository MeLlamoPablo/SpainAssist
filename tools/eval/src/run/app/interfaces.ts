/**
 * Codemode's interfaces as the harness sees them (docs/codemode.md, "Interfaces"): a run's
 * `api.ui.present` shows the user a tree of native components, not one of the app's prompts. The
 * simulator answers prompts, so each interface it can act on becomes a `form` prompt, and its
 * answer goes back the way the renderer sends it: an `onChange` per input, then a click.
 *
 *   inputs      TextField, Select, Choice, MultiChoice, Checkbox, Province, DocumentPicker, PlacePicker and
 *               Appointment become the form field of the same kind (`select` for a Choice).
 *   buttons     with inputs and one button, it is pressed after them; with several (or none of
 *               the inputs), the form gets a `button` select whose options are their labels, so
 *               the answer says which one the user presses.
 *   texts       Form and Section titles, Text, Callout, Facts and Link texts are the message, which
 *               the rules' text matchers read as they read a prompt's.
 *
 * An interface's first render is a prompt at once: components are synchronous, so a run loads
 * its data before `present` and the first tree is the whole question (in 85 Haiku runs no first
 * render changed before it was answered). After an answer, the same interface becomes a new prompt
 * only with a newer tree (the click's effect: an error, the next step) once that tree has held
 * still for a moment (`settleMs`), since a handler runs on after the click. A tree whose buttons
 * are loading, or with nothing to act on, is no prompt. Every render is logged
 * (`interface_render`).
 */
import {
  APPOINTMENT_MORE,
  type PromptResponse,
  type RunInfo,
  type UiElement,
  type UiNode,
} from '@sa/shared';
import type { PendingPrompt } from '../../contracts';

type Field = NonNullable<PendingPrompt['fields']>[number];

/** The key of the field that says which button the user presses. */
export const BUTTON_FIELD = 'button';

/**
 * Whether a prompt is a run's interface. The user cannot dismiss one: an interface left
 * unanswered stays open and its agent keeps waiting.
 */
export function isInterfacePrompt(itemId: string): boolean {
  return itemId.startsWith('wf_');
}

const INPUTS = {
  TextField: 'text',
  Select: 'select',
  Choice: 'select',
  MultiChoice: 'multiselect',
  Checkbox: 'boolean',
  Province: 'province',
  DocumentPicker: 'document',
  PlacePicker: 'map-options',
  Appointment: 'appointment',
} as const;
type InputType = keyof typeof INPUTS;

const TEXT_FIELD_TYPES = new Set(['text', 'email', 'phone', 'number', 'date', 'textarea']);

/** Where a control is, in a way a re-render keeps: its component, label and rank among equals. */
interface Control {
  locator: string;
  component: InputType | 'Button';
  label: string;
  handler: string;
  props: Record<string, unknown>;
  /** A button the form keeps disabled until its inputs are filled in. */
  disabled?: boolean;
}

/** What one tree shows: its texts and the controls the user can act on. */
export interface ReadTree {
  title?: string;
  texts: string[];
  inputs: Control[];
  buttons: Control[];
  /** A button is loading: the run is busy with the last click. */
  loading: boolean;
}

function textOf(nodes: readonly UiNode[]): string {
  return nodes
    .map((node) => (typeof node === 'string' ? node : textOf(node.children)))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function handlerOf(value: unknown): string | undefined {
  return value &&
    typeof value === 'object' &&
    typeof (value as { $handler?: unknown }).$handler === 'string'
    ? (value as { $handler: string }).$handler
    : undefined;
}

/**
 * Reads a tree: its texts in order, every enabled input that has a handler, and every button that
 * has one (a disabled or loading one too: filling the inputs in usually enables it).
 */
export function readTree(tree: UiNode): ReadTree {
  const out: ReadTree = { texts: [], inputs: [], buttons: [], loading: false };
  const seen = new Map<string, number>();
  const locate = (component: string, label: string) => {
    const base = `${component}\u0000${label}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}\u0000${n}`;
  };
  const visit = (node: UiNode): void => {
    if (typeof node === 'string') {
      const text = node.replace(/\s+/g, ' ').trim();
      if (text) out.texts.push(text);
      return;
    }
    const { type, props, children } = node as UiElement;
    switch (type) {
      case 'Form':
        if (typeof props.title === 'string') {
          out.title ??= props.title;
          out.texts.push(props.title);
        }
        if (typeof props.description === 'string') out.texts.push(props.description);
        break;
      case 'Section':
      case 'Callout':
        if (typeof props.title === 'string') out.texts.push(props.title);
        break;
      case 'Facts':
        for (const item of (props.items ?? []) as { label: string; value: string }[]) {
          out.texts.push(`${item.label}: ${item.value}`);
        }
        return;
      case 'Link': {
        const text = textOf(children);
        out.texts.push(text ? `${text} (${String(props.href)})` : String(props.href));
        return;
      }
      case 'Progress':
        if (typeof props.label === 'string') out.texts.push(props.label);
        return;
      case 'Button': {
        if (props.loading === true) out.loading = true;
        const handler = handlerOf(props.onClick);
        const label = textOf(children) || 'OK';
        if (handler) {
          // The renderer does not let the user press a loading button: as good as disabled.
          out.buttons.push({
            locator: locate('Button', label),
            component: 'Button',
            label,
            handler,
            props,
            ...(props.disabled === true || props.loading === true ? { disabled: true } : {}),
          });
        }
        return;
      }
      default:
        if (Object.hasOwn(INPUTS, type)) {
          const handler = handlerOf(props.onChange);
          const label = typeof props.label === 'string' ? props.label : '';
          if (handler && props.disabled !== true) {
            out.inputs.push({
              locator: locate(type, label),
              component: type as InputType,
              label,
              handler,
              props,
            });
          }
          return;
        }
    }
    for (const child of children) visit(child);
  };
  visit(tree);
  return out;
}

/** Whether the user can do something with a tree now. */
export function actionable(read: ReadTree): boolean {
  return !read.loading && (read.inputs.length > 0 || read.buttons.some((b) => !b.disabled));
}

/** A field key from a label: `lower-case-words`, unique in the form. */
function keyFor(label: string, fallback: string, taken: Set<string>): string {
  const base =
    label
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || fallback;
  let key = base === BUTTON_FIELD ? `${base}_1` : base;
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
  taken.add(key);
  return key;
}

function options(props: Record<string, unknown>): { value: string; label: string }[] {
  return ((props.options ?? []) as { value: string; label: string }[]).map(({ value, label }) => ({
    value,
    label,
  }));
}

function fieldOf(control: Control, key: string): Field {
  const { props } = control;
  const component = control.component as InputType;
  const label = control.label || defaultLabel(component);
  const field: Field = {
    key,
    type: INPUTS[component],
    label,
    required: props.required === true,
  };
  switch (component) {
    case 'TextField':
      if (typeof props.type === 'string' && TEXT_FIELD_TYPES.has(props.type))
        field.type = props.type;
      if (typeof props.value === 'string' && props.value) field.defaultValue = props.value;
      break;
    case 'Select':
    case 'Choice':
    case 'PlacePicker':
      field.options = options(props);
      field.required = true;
      if (typeof props.value === 'string' && props.value) field.defaultValue = props.value;
      break;
    case 'MultiChoice':
      field.options = options(props);
      break;
    case 'Checkbox':
      if (props.checked === true) field.defaultValue = 'true';
      break;
    case 'Province':
      field.required = true;
      if (typeof props.value === 'string' && props.value) field.defaultValue = props.value;
      break;
    case 'DocumentPicker':
      // Never required by itself: a form may go on without the file ("si no lo tienes, sigo sin él").
      if (typeof props.value === 'string' && props.value) field.defaultValue = props.value;
      break;
    case 'Appointment':
      field.slots = [...((props.slots ?? []) as string[])];
      field.required = true;
      break;
  }
  return field;
}

function defaultLabel(component: InputType): string {
  switch (component) {
    case 'Appointment':
      return 'Cita';
    case 'PlacePicker':
      return 'Lugar';
    case 'Province':
      return 'Provincia';
    default:
      return 'Respuesta';
  }
}

/** The form a tree asks, and which field is which control. */
export interface InterfaceForm {
  title: string;
  message?: string;
  fields: Field[];
  /** Field key -> the control's locator. */
  inputs: Map<string, string>;
  /** Button label (the `button` field's values) -> the button's locator. */
  buttons: Map<string, string>;
}

export function interfaceForm(read: ReadTree, fallbackTitle: string): InterfaceForm {
  const taken = new Set<string>([BUTTON_FIELD]);
  const fields: Field[] = [];
  const inputs = new Map<string, string>();
  for (const control of read.inputs) {
    const key = keyFor(control.label, control.component.toLowerCase(), taken);
    fields.push(fieldOf(control, key));
    inputs.set(key, control.locator);
  }
  const buttons = new Map<string, string>();
  for (const button of read.buttons) {
    let label = button.label;
    for (let n = 2; buttons.has(label); n++) label = `${button.label} (${n})`;
    buttons.set(label, button.locator);
  }
  if (buttons.size > 1 || (buttons.size === 1 && fields.length === 0)) {
    const labels = [...buttons.keys()];
    const primary = read.buttons.find(
      (b) => b.props.type === 'primary' || b.props.type === undefined,
    );
    fields.push({
      key: BUTTON_FIELD,
      type: 'select',
      label: 'Botón que pulsas',
      options: labels.map((label) => ({ value: label, label })),
      required: true,
      ...(fields.length > 0 && primary ? { defaultValue: primary.label } : {}),
    });
  }
  const title = read.title ?? fallbackTitle;
  const texts = read.texts.filter((text) => text !== read.title);
  return {
    title,
    ...(texts.length > 0 ? { message: texts.join('\n') } : {}),
    fields,
    inputs,
    buttons,
  };
}

/** The event value an input's `onChange` gets for a form answer, or undefined to leave it. */
function eventValue(
  control: Control,
  value: string | string[] | boolean,
): string | string[] | boolean | undefined {
  switch (control.component) {
    case 'Checkbox':
      return value === true || value === 'true';
    case 'MultiChoice':
      return Array.isArray(value) ? value : String(value) ? [String(value)] : [];
    case 'Appointment':
      return value === APPOINTMENT_MORE ? APPOINTMENT_MORE : String(value);
    default:
      return Array.isArray(value) ? value.join(', ') : String(value);
  }
}

function currentValue(control: Control): unknown {
  return control.component === 'Checkbox' ? control.props.checked === true : control.props.value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// -------------------------------------------------------------------------------------------
// The interfaces of a run
// -------------------------------------------------------------------------------------------

interface InterfacePort {
  /** The runs as the renderer gets them (`codemode.state`). */
  runs(): RunInfo[];
  /** The renderer's `codemode.uiEvent`. */
  uiEvent(
    runId: string,
    key: string,
    event: { handler: string; rev: number; value?: string | string[] | boolean },
  ): Promise<boolean>;
}

interface Shown {
  prompt: PendingPrompt;
  form: InterfaceForm;
  rev: number;
}

interface Entry {
  runId: string;
  key: string;
  seq: number;
  /** The rev the last answer acted on: only a newer tree is a new prompt. */
  answeredRev: number;
  /** The tree that last answer acted on (to wait longer for a click that changes nothing). */
  answeredTree?: string;
  shown?: Shown;
  answering: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** When the timer was first set for the tree on screen (a tree that never holds still). */
  waitingSince?: number;
  /** The last rev reported to `onRender`. */
  renderedRev?: number;
  /** The user already said in chat what of this interface they don't know. */
  toldUnknown?: boolean;
  /** The button the last answer pressed. */
  pressed?: string;
  /** The user already said in chat that they cannot send this interface. */
  toldStuck?: boolean;
}

export interface InterfacePromptsOptions {
  port: InterfacePort;
  /** A new prompt: list it (it already is) and announce it. */
  onShown(prompt: PendingPrompt): void;
  /** Something the run's notes should say. */
  onNote(text: string): void;
  /**
   * The user couldn't submit the interface: required fields they had no answer for (labels). A
   * person stuck there says so in chat; it is called once per interface.
   */
  onUnknown?(labels: string[]): void;
  /**
   * The user couldn't submit the interface though no required field lacks an answer: its button
   * stays disabled, or pressing it left the same form (`unchanged`). A person stuck there says so
   * in chat; it is called once per interface, and never after `onUnknown`.
   */
  onStuck?(stuck: { title: string; button: string; unchanged?: true }): void;
  /** A render of an open interface (each rev once). */
  onRender?(render: { runId: string; key: string; rev: number; actionable: boolean }): void;
  /** How long a tree after an answer must hold still to be a prompt (default 1.5 s). */
  settleMs?: number;
  /** The longest a changing tree waits to be a prompt (default 5 s). */
  maxSettleMs?: number;
  /** As `settleMs`, for a tree identical to the one just answered (default 8 s). */
  repeatSettleMs?: number;
  /** How long to wait for the re-render an event causes (default 3 s). */
  renderWaitMs?: number;
}

/** What a person writes in the chat about a form that takes no click. */
export function stuckMessage(stuck: { title: string; button: string; unchanged?: true }): string {
  return stuck.unchanged
    ? `No puedo enviar «${stuck.title}»: pulso «${stuck.button}» y no pasa nada.`
    : `No puedo enviar «${stuck.title}»: el botón «${stuck.button}» no se activa.`;
}

const POLL_MS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The open interfaces of the agents' runs, as prompts of the simulator. */
export class InterfacePrompts {
  private readonly entries = new Map<string, Entry>();
  private closed = false;

  constructor(private readonly options: InterfacePromptsOptions) {}

  /** A run changed (`codemode.run`): its interfaces may have opened, changed or closed. */
  update(run: RunInfo): void {
    if (this.closed) return;
    const open = new Set<string>();
    for (const ui of run.ui) {
      if (ui.status !== 'open' || !ui.tree) continue;
      const id = `${run.id}\u0000${ui.key}`;
      open.add(id);
      let entry = this.entries.get(id);
      if (!entry) {
        entry = { runId: run.id, key: ui.key, seq: 0, answeredRev: -1, answering: false };
        this.entries.set(id, entry);
      }
      if (entry.renderedRev !== ui.rev) {
        entry.renderedRev = ui.rev;
        this.options.onRender?.({
          runId: run.id,
          key: ui.key,
          rev: ui.rev,
          actionable: actionable(readTree(ui.tree)),
        });
      }
      this.schedule(entry);
    }
    for (const [id, entry] of this.entries) {
      if (entry.runId !== run.id || open.has(id)) continue;
      // Closed (answered by the run itself, withdrawn, the run ended): no longer pending.
      if (entry.timer) clearTimeout(entry.timer);
      this.entries.delete(id);
    }
  }

  /** Prompts shown and not answered yet, oldest first. */
  pending(): PendingPrompt[] {
    return [...this.entries.values()]
      .filter((entry) => entry.shown && !entry.answering)
      .map((entry) => (entry.shown as Shown).prompt);
  }

  owns(itemId: string): boolean {
    return isInterfacePrompt(itemId);
  }

  /**
   * Whether an interface is being answered (events still going to the run), or is waiting
   * for its tree to hold still before it is shown: the run is not quiet while a prompt is coming.
   */
  busy(): boolean {
    return [...this.entries.values()].some((entry) => entry.answering || entry.timer !== undefined);
  }

  close(): void {
    this.closed = true;
    for (const entry of this.entries.values()) if (entry.timer) clearTimeout(entry.timer);
    this.entries.clear();
  }

  private latest(
    entry: Entry,
  ): { rev: number; tree: UiNode; title?: string; run: RunInfo } | undefined {
    const run = this.options.port.runs().find((w) => w.id === entry.runId);
    const ui = run?.ui.find((u) => u.key === entry.key && u.status === 'open');
    return run && ui?.tree ? { rev: ui.rev, tree: ui.tree, run } : undefined;
  }

  /** Shows the interface as a prompt once its tree has held still, if the user can act on it. */
  private schedule(entry: Entry): void {
    if (entry.answering) return;
    const now = this.latest(entry);
    if (!now || now.rev <= entry.answeredRev) return;
    // Re-rendered before it was answered (options loaded, a value changed): `show` decides.
    if (entry.shown?.rev === now.rev) return;
    const repeat =
      entry.answeredTree !== undefined && entry.answeredTree === JSON.stringify(now.tree);
    // A first render (never shown, never answered) is the whole question: no wait.
    const first = entry.answeredRev === -1 && !entry.shown;
    const settle = first
      ? 0
      : repeat
        ? (this.options.repeatSettleMs ?? 8000)
        : (this.options.settleMs ?? 1500);
    // A tree that keeps changing (a progress text) is shown anyway after a while.
    const waitingSince = entry.waitingSince ?? Date.now();
    const left = Math.max(settle, this.options.maxSettleMs ?? 5000) - (Date.now() - waitingSince);
    if (entry.timer) clearTimeout(entry.timer);
    entry.waitingSince = waitingSince;
    entry.timer = setTimeout(
      () => {
        entry.timer = undefined;
        entry.waitingSince = undefined;
        this.show(entry);
      },
      Math.max(0, Math.min(settle, left)),
    );
  }

  private show(entry: Entry): void {
    if (this.closed || entry.answering) return;
    const now = this.latest(entry);
    if (!now || now.rev <= entry.answeredRev) return;
    const read = readTree(now.tree);
    // A first render with inputs is a question whatever its button shows: nothing was clicked
    // yet, so a loading button is a module's way to say "fill this in first".
    const unanswered = entry.answeredRev === -1 && read.inputs.length > 0;
    if (!actionable(read) && !unanswered) {
      // Busy again (a loading button), or nothing left to do: no longer a question.
      entry.shown = undefined;
      return;
    }
    const form = interfaceForm(read, now.run.title ?? 'Pregunta');
    // The click led back to the very form it was pressed on: asked again, and the user says so.
    if (entry.pressed !== undefined && entry.answeredTree === JSON.stringify(now.tree))
      this.stuck(entry, { title: form.title, button: entry.pressed, unchanged: true });
    if (entry.shown) {
      const was = entry.shown.form;
      if (
        was.title === form.title &&
        was.message === form.message &&
        same(was.fields, form.fields)
      ) {
        // The same question: the prompt the simulator has stays valid.
        entry.shown = { ...entry.shown, form, rev: now.rev };
        return;
      }
    }
    entry.seq += 1;
    const prompt: PendingPrompt = {
      itemId: `wf_${entry.runId}:${entry.key}:${entry.seq}`,
      // Only agents have runs: the coordinator has plain tools.
      agent: 'procedure',
      kind: 'form',
      title: form.title,
      ...(form.message ? { message: form.message } : {}),
      fields: form.fields,
    };
    entry.shown = { prompt, form, rev: now.rev };
    this.options.onShown(prompt);
  }

  /** Plays a form answer on the interface: each input's change, then the click. */
  async respond(itemId: string, response: PromptResponse): Promise<void> {
    const entry = [...this.entries.values()].find((e) => e.shown?.prompt.itemId === itemId);
    if (!entry?.shown || entry.answering) throw new Error(`No pending interface ${itemId}`);
    if (response.kind !== 'form')
      throw new Error(`An interface takes a form answer, not ${response.kind}`);
    const { form, rev: shownRev } = entry.shown;
    entry.answering = true;
    try {
      if (response.dismissed || !response.values) {
        // The renderer has no way to dismiss an interface: the user leaves it open.
        entry.answeredRev = entry.shown.rev;
        this.options.onNote(`interface ${itemId} was left unanswered (dismissed)`);
        return;
      }
      const values = response.values;
      for (const [key, locator] of form.inputs) {
        const value = values[key];
        if (value === undefined) continue;
        const now = this.latest(entry);
        if (!now) return;
        const control = readTree(now.tree).inputs.find((c) => c.locator === locator);
        if (!control) {
          this.options.onNote(`interface ${itemId}: "${key}" is no longer on screen`);
          continue;
        }
        const next = eventValue(control, value);
        if (next === undefined || same(next, currentValue(control))) continue;
        await this.options.port.uiEvent(entry.runId, entry.key, {
          handler: control.handler,
          rev: now.rev,
          value: next,
        });
        await this.rendered(entry, now.rev);
      }
      const choice = values[BUTTON_FIELD];
      const label =
        typeof choice === 'string' && form.buttons.has(choice)
          ? choice
          : form.buttons.size === 1
            ? [...form.buttons.keys()][0]
            : undefined;
      let now = this.latest(entry);
      if (!now) return;
      if (label === undefined) {
        entry.answeredRev = now.rev;
        entry.answeredTree = JSON.stringify(now.tree);
        entry.pressed = undefined;
        return;
      }
      const locator = form.buttons.get(label);
      let button = readTree(now.tree).buttons.find((b) => b.locator === locator);
      // The form may enable it a moment after its inputs changed.
      const deadline = Date.now() + (this.options.renderWaitMs ?? 3000);
      while (button?.disabled && Date.now() < deadline) {
        await sleep(POLL_MS);
        now = this.latest(entry);
        if (!now) return;
        button = readTree(now.tree).buttons.find((b) => b.locator === locator);
      }
      if (!button || button.disabled) {
        this.options.onNote(
          `interface ${itemId}: the button "${label}" is ${button ? 'still disabled' : 'no longer on screen'}`,
        );
        const unknown = form.fields
          .filter((f) => f.key !== BUTTON_FIELD && f.required && emptyValue(values[f.key]))
          .map((f) => f.label);
        if (button && unknown.length > 0 && !entry.toldUnknown) {
          entry.toldUnknown = true;
          this.options.onUnknown?.(unknown);
        } else if (button) this.stuck(entry, { title: form.title, button: label });
        // Not answered as far as the form goes: what is on screen now is asked again.
        entry.answeredRev = shownRev;
        entry.answeredTree = undefined;
        return;
      }
      entry.answeredRev = now.rev;
      entry.answeredTree = JSON.stringify(now.tree);
      entry.pressed = label;
      await this.options.port.uiEvent(entry.runId, entry.key, {
        handler: button.handler,
        rev: now.rev,
      });
    } finally {
      entry.shown = undefined;
      entry.answering = false;
      if (this.entries.get(`${entry.runId}\u0000${entry.key}`) === entry) this.schedule(entry);
    }
  }

  /** The user says in chat, once, that they cannot send the interface. */
  private stuck(entry: Entry, stuck: { title: string; button: string; unchanged?: true }): void {
    if (entry.toldUnknown || entry.toldStuck) return;
    entry.toldStuck = true;
    this.options.onStuck?.(stuck);
  }

  /** Waits for the re-render an event causes (none comes when the tree did not change). */
  private async rendered(entry: Entry, rev: number): Promise<void> {
    const deadline = Date.now() + (this.options.renderWaitMs ?? 3000);
    while (Date.now() < deadline) {
      const now = this.latest(entry);
      if (!now || now.rev > rev) return;
      await sleep(POLL_MS);
    }
  }
}

/** No answer: left out, or blank. */
function emptyValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  );
}
