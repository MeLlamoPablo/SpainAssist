# Codemode

Status: the app's only harness. Built behind a `codemode` feature flag (2026-11-08) and shipped to
everyone on 2026-11-14, when the flag and the classic harness (an assistant that started one agent
per procedure, one tool call per step) were removed. Research and the options considered:
[research/codemode.md](research/codemode.md). This page is the design as built, the decisions taken
without asking (to review, in [Decisions for review](#decisions-for-review)), and how it was
verified.

Profiles from before keep their procedures' cards and the chat the user sees. The classic
assistant's model context (`assistant/session.jsonl`), the procedures' agent sessions and their
pending questions are not carried over: the coordinator starts a fresh context with the cards on
its first message, and a procedure left half done is continued by asking for it in the chat.

## What changed from the classic harness

| Classic harness | Codemode |
| --- | --- |
| One agent per procedure; the procedure is the agent's | Procedures are durable records; agents work on any of them, one agent can serve several |
| One tool call per step, a model turn after each | One `codemode` tool: a JavaScript module does many steps (in parallel where it can) without a turn in between |
| A form blocks the agent's turn; every answer costs a turn before the next step | Interfaces are rendered by the run itself; the run continues after the answer with no turn, and the agent's turn ends while the user answers |
| The assistant asks before it starts a procedure | The coordinator only delegates (plain tools, no codemode): agents research, ask in interfaces and create the cards once they know the plan; the coordinator never asks ([The coordinator](#the-coordinator)) |
| A form survives a restart as a prompt; the agent gets a new message | A run resumes from the agent's state: memoized steps are not repeated, open interfaces come back with what the user typed; native prompts (a confirmation, a phone call) are cancelled and the run hears it was interrupted |
| Questions on each card | Every question in one place above the cards ("Para ti", no heading), not tied to any procedure |

Measured on the same task, in the real app (see [Empirical verification](#empirical-verification)):
the first question reaches the user twice as soon (6.4 s against 13.9 s), with 8 model calls instead
of 9.

## Architecture

```mermaid
flowchart TB
  subgraph Main["Main process (source of truth)"]
    P["Procedures<br/>cards + private context, versions"]
    W["RunService<br/>agent state: memo, interfaces; runs, events"]
    A["CodemodeAgents<br/>agents, activity"]
    C["CodemodeCoordinator<br/>start, report, deliver, wake"]
  end
  subgraph Hosts["Agent processes (one per agent)"]
    O["Coordinator (the chat)<br/>agent_* tools"]
    G["Agents a_…<br/>codemode tool"]
    E["RunEngine + QuickJS runs"]
  end
  R["Renderer: Para ti, cards, meter"]
  G --> E
  O -->|"bridge: agents.*, procs.list/get"| C & P
  E <-->|"bridge: run.*, procs.*, browser.*"| W & P
  R <-->|"codemode.state / uiEvent / events"| W & A
  C --> A
```

- **Roles.** The coordinator is the chat's agent (`assistant`; version 2 of the chat, see
  [The coordinator](#the-coordinator)): it only delegates, with six plain tools. Background agents
  (`a_…`) are started by the coordinator for a piece of work, create its procedures and drive their
  pages themselves (no subagents: see [decision 15](#decisions-for-review)). Every agent has a
  single tool, `codemode`, and the declaration of its API in its system prompt
  (`packages/agent/src/codemode/declarations.ts`, `prompt/codemode.ts`).
- **Where runs execute.** In the process of the agent: a fresh QuickJS (WebAssembly) instance
  per run, the same sandbox `run_script` used, with a CPU slice limit instead of a wall-clock
  limit (a run may wait hours for the user). Main is the source of truth: every durable change
  goes to it before the run continues, so a run is only an executor. Model-written code never
  runs in main. QuickJS has no `Intl`: the sandbox's `Intl` and `toLocale…` methods are the
  FormatJS polyfills (`packages/agent/src/codemode/intl.ts`). A run loads from `dist/intl` only
  the parts and the locales its module uses: the first date it formats costs about 0.4 s, the
  first text it compares about 0.3 s and 25 MB of its heap. The default locale and time zone are
  the host's.
- **State belongs to the agent** (since 2026-11-20; before, to a model-named "workflow", and two
  agents on the same task picked the same name and silently inherited each other's answers).
  `agents/<id>/state.json` holds the memo values, the interfaces by key (latest tree, durable
  values, result once closed) and the agent's runs that are not over (source, status), next to
  its record, activity log and pi session; `procedures/<id>/context.json` the private working
  context. The old `workflows/` store is deleted at startup, without migration.

### A run's life

1. `codemode({ title, procedures, source })` → `run.begin`: a run with an app-assigned id
   (`run_…`), started with the agent's state. The model never names a run.
2. The module's `main(api)` runs. `api.state.memo(key, fn)` stores the value in main before
   resolving; any later run of the agent gets it without running `fn`. `api.ui.present(key,
   render)` renders the interface to a tree, sends it (main validates it and locates map
   addresses before the renderer sees it) and waits; a closed key returns its stored result. Keys
   are the model's responsibility: the prompt says they are shared by all its runs, even two at
   once, and never to reuse one for something else. There is no joining, locking or collision
   detection; a key open in another run of the agent is refused (`conflict`).
3. The host long-polls the user's events (`run.events`) and dispatches them into the run;
   handlers update durable state (`useDurableState`, stored in main) and re-render.
4. The tool call returns when `main` ends, however long the user takes: the agent's turn stays
   open meanwhile (the meter shows it waiting for the user), so the agent writes no report and
   the coordinator has nothing to relay until the run is over. Its result holds the run's console
   output and the notes the user left on actions (a captcha's characters), which reach the agent
   even when the module's code drops them. A run that ends leaves no record; an interface it left
   open is withdrawn, keeping its durable values for the next run that presents its key. A
   message from the coordinator is urgent when the coordinator says so, and always when the agent
   waits for the user on an interface (the user probably answers or corrects it in the chat). An
   urgent message steers the agent's turn and cancels its runs: the agent reads it at once and
   presents the interface again if it still applies. Other messages wait for the turn to end.
5. If the process goes away (crash, provider change, app restart), main keeps the record of a
   waiting run and its interface stays on screen. When the app starts, or when the user acts on
   it, main starts its agent, whose host runs it again (`run.resumable`, `run.begin` with its id:
   the module runs again from the agent's state, which reaches the open interface without
   repeating anything memoized; what is not memoized is fresh) and gets the queued events. A run
   that fails on the way is an ordinary failed run: its interface goes. The run's record keeps
   the id of the `codemode` call that started it, and the host gives the outcome to the model as
   that call's result: the agent's turn goes on from where its process ended (pi starts runs only
   from a prompt; `patches/` adds `AgentSession.startRunWith`, three lines). If a message reached
   the agent first, the call is no longer the end of its session, and the agent reads the outcome
   as a message (`[Run run_… (title) succeeded]`). A run that was running is
   `interrupted`: its agent hears it once, with its next message, and decides; the record goes
   with the note.

### Determinism without a journal

Everything durable is keyed by an explicit name (memo keys, interface keys, durable names), never
by call order. That makes `Promise.all`, races and parallel interfaces replay-safe, which a
positional journal (Cloudflare's design) is not. Memoized values are JSON round-tripped on the first
run too, so first runs and replays see identical values. What is not memoized runs again in a
later run: idempotent reads and card updates are fine; anything that must not repeat (a submission,
a payment) goes in `api.state.memo`. That is the contract the prompts teach.

## The API

The full declaration is generated for agents (`declarations.ts`, 17 k characters). In short:

- `api.state`: `memo`, `get`, `set`, `delete`, `keys`.
- `api.ui`: `present(key, render)`, `close(result, key?)`, hooks `useDurableState`, `useState`,
  `useMemo`; components from `@spainassist/ui`: Form, Section, Text, Callout, Facts, Link, Divider,
  Progress, TextField, Select, Choice, MultiChoice, Checkbox, Province, DocumentPicker, PlacePicker,
  Appointment, Actions, Button. JSX, no other imports. The user submits with a Button: the
  first render needs exactly one `<Actions>` with a Button, and every Button an `onClick`, or
  `present` throws in the module (in evals, forms with no button waited for ever); so does an
  empty handler (`onChange={() => {}}`), which drops what the user does. A field that asks for personal data
  (TextField, Select, Choice, Province) carries a `vaultKey` ("email", "custom.<slug>"; never the
  CAN or a PIN): when its interface closes, however it closes, main saves the field's value to
  Mis datos (`uiTreeAnswers`, from the last tree; skipped when the field has an `error` or the
  value is already saved) and says so in the chat; answers the vault refuses (fixed reasons, never
  values) reach the agent as a line in the run's logs. The user has no "save my data" choice and the
  agent no call to make; `api.vault.save` is for personal data found elsewhere.
- `api.procedures`: `list`, `get` (a full id or one of the agent's keys), `getOrCreate({ id, title, …card })`, and handles with `update`
  (optimistic concurrency), `refresh`, `context`/`setContext` (private working context).
- `Promise.all` and `Promise.allSettled` run work at once: the host runs at most 10 operations of a
  run at a time and queues the rest.
- `api.setStatus(status)` (the agent's line on the meter, an ongoing action: "Analizando la página de Correos…"; the
  coordinator sets it in `agent_start` and `agent_message`), `api.output.image(image)`.
- `api.search`, `api.fetchUrl`, `api.fetch` (public HTTP, the old run_script fetch), `api.boe`,
  `api.vault`, `api.documents`, `api.feedback`.
- Agents: `api.browser.currentPage()` → a Playwright-shaped `Page` (locators:
  `getByRole`, `getByLabel`, `getByText`, `locator`, `filter`, `nth`…; actions: `click`, `fill`,
  `selectOption`, `check`, `setInputFiles(names)`; reads: `textContent`, `count`,
  `allTextContents`, `evaluate`…; `snapshot()`, the one way to look at a page; the app-typed secrets
  `fillFromVault`, `loginClave`, `fillFromUser`; `withCertificate`), `api.user.confirm`,
  `requestAction`, `requestCredential`, `phoneCall`.
- No `api.agents`: only the coordinator starts agents, with its own tools.

Errors are `CodemodeError { code, message, op, effect: "not_started" | "applied" | "unknown" }`.
The error of a failed call has the stack of the call, however long it waited: the model reads
the module's line of the call that failed (`module.js:4`), not only the first line of the error.
A page's alert, confirm or prompt fails the call that meets it with `page_dialog` and the dialog's
text (the page waits until `page.dialog.accept(text?)` or `dismiss()` answers it), and says whether
the call had already happened, so the model doesn't repeat a submission.

**Research before documents.** `api.documents.create` throws (`bad_request`, "Research first…")
until the model has read `api.search` results in an earlier run: one whose report reached the
model before the current run started.
The current run's own searches never count, so a workflow can't search and write the document
from a template in one go, as Haiku did (the search only in private notes, the Modelo 600 never
read). Every executed search reaches the model once: main's return value or logs if they show it
(its first 200 characters, raw or JSON-escaped), else appended to the report ("Searches main
didn't return", 4 k characters each, 16 k in all). Memoized searches aren't executed again, so
they aren't shown again. The flag is a pi custom entry in the agent's session
(`spainassist.research_seen`, outside the model's context), so it survives the agent's process
ending and lasts the conversation; with no research backend there is no gate.

**Run traces.** When a run ends, the host appends its timeline to the session as another custom
entry outside the model's context (`spainassist.run_trace`): the run's id, title, outcome, start
and end, and each `api.*` call (op, start, duration, error, what it gave the module; the URL of
`browser.goto` and `fetchUrl`), plus each interface from open to close; at most 500 calls, 16,000 characters of each result and 200,000 of all. `tools/trace-viewer`
draws it under the `codemode` call that started the run.

**Research can't be cut by the module.** `api.search` resolves to a `String` object whose
`slice`, `substring` and `substr` give it back whole, and the sandbox's `String(x)` returns that
object for it (`new String` stays the real one): real runs wrote `r.slice(0, 6000)`,
`research.slice(2800, 9000)` and `String(legal).slice(0, 1500)` into their notes and results.
What the model reads of a run has one limit, `RESULT_CHARS` (50 k characters, `@sa/agent`): the
tool result, and the value and logs of the message main sends for a run that ended after its
call returned (it was 30 k and 4 k; a 4 k message cut 60% of a run's research).

## The coordinator

The chat's agent only delegates. It has no codemode: one call per turn needs no module, and a
weak model does better with six tools than with a `.d.ts` (`packages/agent/src/tools/coordinator.ts`,
`prompt/coordinator.ts`):

| Tool | For |
| --- | --- |
| `agent_start(title, brief, procedures?)` | Any request: something to do or only to know. The brief is the user's words |
| `agent_message(agentId, message, urgent?)` | Anything more the user says: an answer, news, a correction |
| `agent_stop(agentId)` | Only when the user asks |
| `agent_list()` | The agents, to find the one to message |
| `procedure_list()`, `procedure_read(id)` | The cards, read-only: "¿cuándo es mi cita?" needs no agent |

No research, interfaces, vault, approvals or procedures of its own; the bridge refuses those
methods to it too (`codemodeMayCall`). Agents narrow the request down (research, then one interface
for what research can't answer) and create the cards with `api.procedures.getOrCreate` once they
know which procedures the user has. A question that only wants information is answered by the
agent's report, which the coordinator relays.

- **It never asks in chat.** A chat question stops everything until the user answers, while an
  interface lets the work go on. The prompt says so; the host doesn't enforce it. A check that
  made the model start or message an agent and write the message again was removed: on a turn
  relaying a report there were no user words to pass on, so the model made up an instruction
  for the agent, which then overrode the user for the rest of the session (2026-11-10).
- **Chat versions.** The chat the user sees (`assistant/transcript.json`) is one for every
  version of the chat's agent; its model context is not (`CHAT_VERSION`, `app/paths.ts`): version
  1, the classic assistant, left `assistant/session.jsonl`, no longer read; version 2, this
  coordinator, `assistant/session-v2.jsonl`. A new version starts with a fresh context, so it never reads back
  calls of tools it no longer has (the first codemode coordinator's `codemode` calls, in
  `assistant/codemode-session.jsonl`, are left unread). The procedures' cards ride on its first
  message, so it still knows what the user has going.

## Procedures, decoupled

- A procedure is a card the user sees plus a **private working context** (notes and data for
  agents, never shown), readable by every agent on demand.
- **Optimistic concurrency.** Every change bumps `version`; `procedure.update` sends the version it
  read and gets `conflict` when anyone changed the card since (another agent, the user renaming
  it). The spec's "lease" is this compare-and-swap: a workflow that waited an hour for the user
  cannot overwrite what happened meanwhile.
- **Stable keys.** `getOrCreate({ id: "renovar-dni" })` maps the key to
  `p_` + sha256(agent id, key): the same procedure in every run of that agent, so a later run
  never recreates it; `get` resolves a key the same way. A full id gets an existing one, so two
  agents can share a card deliberately. Each run's default procedure (prompts, documents, the
  page) is the one the agent touched last: `run.begin` hands the run the agent's list, and
  `getOrCreate`/`update` move theirs to the front.
- **What agents read.** Every agent's first message carries the cards (status, current step, what
  is missing, the next action); later messages carry them again only when they changed. Private
  context is always on demand.

## Interfaces and where they appear

Runs render native components only: main validates every tree (`uiTreeProblem`, zod schemas
per component, size and depth limits) and the renderer draws it with the app's own controls (map
with pins, appointment slots, document picker with scanning…). Text is never HTML. Handlers are
ids; the user's events go back through main. Inputs keep what the user types locally, so typing
never waits for a round trip.

A tree can pass validation and still make the renderer fail (a value one of its controls can't
show). Each node renders inside an error boundary: the interface leaves the screen and the
renderer tells main (`codemode.uiFailed`, naming the component, its label and the module's
components that rendered it), which sends the run an event with the reserved handler `UI_FAILED`.
The kernel then rejects that interface's `present` with a `CodemodeError` whose stack is the
`present` call's, exactly as if main had refused the tree: the module throws at that line, and
can catch it. With no run, main wakes the agent; the resumed run presents the interface again
and hears the failure then.

**Decision: questions are not tied to procedures** (the classic design kept each procedure's
questions on its card). Every interface and native prompt appears above the procedure cards, in a section the code calls **"Para ti"** (`ForYou.tsx`) and
the screen shows without a heading: the questions' boxes are enough. A question doesn't say which procedure it is
for, and cards don't point to their questions: the question's own title says what it is about
("Cita para renovar el DNI"), which is usually obvious. Agents record the procedures they touched,
but the renderer never receives that list, and a document the user adds in an interface is saved
to Mis datos without a procedure. An earlier version labelled each question with its run's
procedures. It was dropped as complexity without enough use: a run serving several procedures
labelled every question with all of them, and the labels depended on which procedures the model
declared.

## Browser

The run's sandbox builds Playwright locators as data (`["getByRole","button",{"name":"Enviar"}]`)
and the app replays them on the real page with the real Playwright API
(`packages/browser/src/locator.ts`), so waiting, strictness and errors are Playwright's. Only the
listed steps exist; nothing reaches the context, the browser or other procedures. Locator targets go through the same bridge handlers as every page action (domain allowlists,
input type checks, approvals).
The browser is headless; `page.reopenHeaded()` moves the procedure to a headed Chromium when a
site refuses it, and only after a headless attempt (`apps/desktop/src/main/browser/routed.ts`).

**`evaluate` and secrets.** Page code is allowed (structured extraction is one of codemode's main
wins) and runs only in the page: the app gives Playwright a function whose `toString()` is the
model's source, which Playwright serializes and never calls in main. While a secret the app typed
is in the page's current document, `evaluate` is refused; `inputValue`/`getAttribute('value')` on
password or secret fields are always refused; results are masked. That keeps the documented
guarantee that model-written code cannot obtain a typed credential.

## UI redesign

Follows the three exploration screenshots (a list of cards, a card's requirements popover, a
completed card with its details open). It lives in `features/codemode`
(`ProceduresView`, `ProcedureRow`, `ProcedureDetails`, `OutcomePill`) and reuses the card's menu,
rename and appointment links (`features/procedures/CardParts.tsx`) and the empty state
(`EmptyProcedures.tsx`) of the classic design, which was removed with the flag (decision 13).

- **Cards are rows, not boxes:** the procedures are one list separated by thin dividers. Each has
  its title and administration, a status pill only when it ended or stopped ("Completado",
  "Bloqueado", "Cancelado", a problem), and the menu.
- **Two columns.** Left: the key facts as bullets ("Coste: Gratis."). The summary shows there only
  while there are no facts yet; otherwise it moves into the details. Right: **what needs doing**. A
  problem, "Siguiente: …" (with the current step's detail under it, and Maps/Calendar for an appointment)
  or what the administration is doing, and **"Necesitas"**: a box with each missing requirement
  and its detail. The last row, "+ 3 requisitos", opens a popover on hover or click with the
  others (the ones the user has, those not needed, missing ones past the fourth). Narrow panes
  stack the columns.
- **"Detalles"** (bottom right) folds the rest: the summary, the plan's steps on the left,
  documents and official sources on the right, and the requirements when none is missing (with
  something missing they are already in the box above).
- **The agent meter is apart from the cards:** a small panel floating at the bottom of the
  procedures pane while anything works, one row per piece of work ("Empadronarme en Madrid ·
  Leyendo sede.madrid.es") with a spinner and a round stop button. After three rows it shows "Ver N más". A row's title leads to its card. Cards no longer carry a "Trabajando" mark or the meter's details.
- **"Para ti"** (see above) stays above the list without a heading, its questions in boxes so
  they stand out from the rows, with no procedure labels. The tab badge counts its interfaces and the cards whose turn is
  the user's.
- Choices the screenshots left open: where questions go (still "Para ti", decision 5), the summary
  (moved into the details rather than dropped), the elapsed time in the meter (dropped, as in the
  screenshots), and what the right column shows when nothing is missing (no box: the requirements
  go into the details).

## Verification

### Formal verification

`packages/agent/test/helpers/protocol-model.ts` models the protocol as transition rules (main's
`RunService` and the hosts' `RunEngine`): one module of an agent
`read → memo a → ui q → memo b (a submission) → update procedure → end`, two processes of the agent, the
user, and bounded faults (process crashes, app restarts, a run its host loses without telling main,
someone else updating the procedure). A breadth-first explicit-state search checks on every state:

- a stored memo value is never recomputed (at most once, plus once per fault during its effect);
- an answered interface never opens again;
- never two live runs of a record;
- a finished run shows no interface; "waiting for the user" always has one on screen;

and on the state graph, without any further fault: an open interface can always be answered, and
the run can always end.

**It found a real bug.** The original rules failed liveness with a two-step counterexample
(`codemode 0 → zombie 0`): a run whose host lost it without its `workflow.end` reaching main kept
receiving the user's events. Fixes: main sweeps for runs that stopped polling (the run ends as
`interrupted` and its interfaces are withdrawn; a host that still executes it hears so on its next
poll, and its agent reads that as the outcome of its call); a run cancelled from main answers its
host's poll with `ended` (it answered `not_found`, which the host retried forever).

| Rules | Fault budget | States | Transitions | Violations |
| --- | --- | --- | --- | --- |
| Original | 1 crash, 1 restart, 1 lost run, 1 concurrent update | 23,946 | 82,730 | 2 (liveness) |
| Fixed | same | 41,215 | 143,493 | 0 |
| Fixed | 2 crashes, 1 restart, 1 lost run, 1 update | 108,301 | 409,917 | 0 |
| Fixed | 2 crashes, 2 restarts, 2 lost runs, 1 update | 551,435 | 2,277,578 | 0 |

The model is an abstraction: it is as good as its correspondence with the code. Two checks close
the gap: a randomized property test runs 60 seeded random modules (parallel memo groups and
interfaces) on the **real** runtime, cancelling them at random points and resuming from the stored
state, and checks the same properties plus that the result equals a run without crashes
(`codemode-protocol.test.ts`); and the main-process tests drive the real `RunService` through
the stale-run, resume and restart paths (`apps/desktop/src/main/codemode/codemode.test.ts`).

### Tests

- Runtime (`packages/agent/test/codemode-runtime.test.ts`): memo replay, `Promise.all` determinism
  under reordering, interfaces with durable state resumed after a restart, handler errors, unknown
  components, the loop guard, the concurrency limit, locators as data, roles, cancellation.
- Host (`codemode-host.test.ts`): operations to bridge calls (procedure header, structured results),
  the declaration per role and that every declared API exists.
- Main (`codemode.test.ts`, through the real composition root): roles and the procedure
  header, keys and optimistic concurrency, tree validation and map lookups, agents' briefs and
  reports, waking and resuming, restart persistence, stale runs, outcomes delivered later.
- End to end (`tools/eval/test/codemode/e2e.test.ts`): the real app, the real agent host, QuickJS,
  the bridge and a scripted model answer the spec's renta example; the user is played through the
  renderer API.

### Empirical verification

Measured before the classic harness was removed (its bench, `tools/eval/src/codemode/bench.ts`,
went with it): it ran the spec's "¿tengo que presentar la renta?" through both
harnesses in the real app, with the real agent hosts, each scripted with the shortest tool sequence
its prompts call for (classic: the assistant starts a procedure; its agent reads the vault, reads
the official page, updates the card, asks, decides, reports; the assistant tells the user.
Codemode: the coordinator starts an agent; the agent's one run creates the card, asks while it
reads the official page, checks the income against it and updates the card; the coordinator relays the agent's two
reports). Every model call takes the same simulated latency.

With 2.5 s per model call and the user answering in 8 s (medians of 3 runs; the runs varied by
under 0.1 s):

| Harness | Model calls | Calls after the answer | Time to the question | Answer → result | Total |
| --- | --- | --- | --- | --- | --- |
| classic | 9 | 3 | 13.9 s | 7.5 s | 29.5 s |
| codemode | 8 | 3 | 6.4 s | 7.6 s | 22.0 s |

Until 2026-11-10 the codemode coordinator ran this module itself: 4 model calls, the question at
3.7 s, the result 5.1 s after the answer. Delegating costs two coordinator turns before the
question and one relay after it; what it buys is a coordinator that never asks in chat
([The coordinator](#the-coordinator)).

Fixed context per request (system prompt and tool schemas): 25.6 k characters for a codemode
agent against 45.5 k for a classic procedure agent; 6.7 k for the coordinator (prompt 3.6 k, tool
schemas 3.1 k) against 20.5 k for the classic assistant.

What this does and does not show: it measures the harness (turns, waiting, context), with model
behaviour held fixed. It does not measure whether real models write good modules. That needs a
SpainBench run with real models (`docs/EVAL.md`). The first comparison (170 runs, 2026-11-09) is in
[research/codemode-eval-2026-11.md](research/codemode-eval-2026-11.md).

## Decisions for review

1. **Runs execute in the agent's process; main keeps the state.** Considered: a runner in main
   (better lifecycle, but model code next to every secret) and a dedicated runner process (more
   plumbing). The agent process already is the least-privileged place, and making main the source
   of truth lets a new process of the agent resume a waiting run.
2. **QuickJS over a V8 isolate or an Electron renderer.** Already shipped and hardened (the classic `run_script`),
   portable, engine-level memory and CPU limits, no native builds. React compatibility was not needed:
   the kernel's hooks renderer (`kernel.ts`) produces trees for native components.
3. **Keyed durability instead of a positional journal**, with re-execution of what is not memoized.
   It keeps parallelism replay-safe; the price is that the model must memoize effects, which the
   prompt and the API documentation say.
4. **No detaching** (since 2026-11-29): the `codemode` call returns when the run ends. Until then
   it returned once the run waited for the user (or after 2 minutes) and the outcome arrived
   later as a message: each question ended the agent's turn with a report that the coordinator
   relayed to the user as news. The chat never blocks (the coordinator is another agent), and a
   message for the agent stops the run that would keep it from reading it.
5. **Questions are not tied to procedures** ("Para ti", above): no label on a question, no pointer
   on a card, in both harnesses. This also moves the classic harness's procedure questions off the
   cards.
6. **The coordinator only delegates** (it researched and asked quick questions itself until
   2026-11-10). SpainBench showed it asking in chat before any work started (with Haiku 5.5, 32 of 55 runs
   outside vida laboral failed before any agent started, most on such a question;
   [research/haiku-codemode-eval-2026-11.md](research/haiku-codemode-eval-2026-11.md)):
   a terrible experience, since nothing happens until the user answers. Now agents ask, in
   interfaces, while the work goes on. See [The coordinator](#the-coordinator).
7. **The spec's lease is optimistic concurrency** (versions and `conflict`), not an exclusive lock:
   a run that waits for the user must not block everyone else's updates.
8. **Procedure keys are scoped to the agent** (since 2026-11-20; before, to the workflow, so that
   a run with a new name made a second card for the same key).
9. **The procedures' cards ride on the first message and on later ones only when they changed**
   (the spec: every agent sees them on its initial message). For the never-ending coordinator,
   only the initial message would go stale.
10. **Browser contexts stay per procedure**; a run's page is that of the procedure it touched last.
    It keeps every procedure-scoped safety path (downloads, signatures and approvals on the card).
11. **One snapshot: `page.snapshot()`** (the spec's `page.captureSnapshot()`), the classic tools'
    snapshot: masked, trimmed to a budget on heavy pages, with refs as a fallback (code acts through
    locators). Playwright's `ariaSnapshot()` is not offered: two near-identical outputs invited the
    wrong choice (an untrimmed dump of a whole page, no refs); calling it says to use
    `page.snapshot()`, or `innerText()` for a part of the page. Actions return a compact result
    (downloads, signatures, notes) instead of `void`, so downloads are not lost.
12. **Tool results stay in English, the UI in the user's language**, as before.
13. **The redesign came with codemode.** Its main choices answer codemode's decoupling
    (questions apart from the cards, a meter apart from them); in the classic harness a question
    belonged to exactly one procedure, so it sat on its card next to its facts. The classic design
    was kept, frozen, while the flag existed, and removed with it. The design is covered by a web
    e2e test against the preview (`e2e/tests/codemode-ui.spec.ts`) and the Electron ones.
14. **Interrupted runs are not run again automatically.** Anything not memoized would repeat;
    the agent decides, told by main.
15. **No subagents** (removed 2026-11-10 after the SpainBench comparison). Agents could lend their
    page to a browsing subagent (`api.subagents.useBrowser`) or delegate a task (`run`); in the
    comparison subagents cost 45% of codemode's model spend, browsed one step per turn, and lost
    the procedure's structure in their prose answers (appointment slots the user never saw, a
    vehicle report never requested). Agents now drive their pages in multi-step runs, whose
    results are only what their code returns.
    [research/codemode-subagents.md](research/codemode-subagents.md).
16. **No `api.classify`** (removed 2026-11-14). It was one quick model call that picked one of
    several options, so a module could branch in code on a judgement, with an "unknown" option
    of its own. In 625 Haiku codemode runs agents wrote it twice, both before the coordinator
    stopped asking (2026-11-10), and once only to re-read the value of their own select; Sol's 4
    calls in `tasa-790-012` ran one branch only. Agents ask in forms and branch on their values,
    and judge research in their own turn. Bring it back if a module needs a judgement in code.

## Known gaps

- Real-model quality: one SpainBench comparison so far (above), before the changes it led to
  (no subagents, approvals only before binding steps, hooks in `present`'s render).
- Feedback recipes (reusable module source in feedback entries, research memo §10) are not built.
- The Playwright surface is a subset; network interception, raw cookies, frames by name and CDP
  stay out on purpose.
- An agent whose run waits for the user keeps its process, for as long as the user takes.
