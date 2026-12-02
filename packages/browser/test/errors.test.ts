import { describe, expect, it } from 'vitest';
import { toActionError } from '../src/errors';

describe('action errors say what to do next', () => {
  it('a hidden element: act on what the snapshot shows', () => {
    const err = toActionError(new Error('locator.click: element is not visible'), 'click e12');
    expect(err.message).toBe(
      'Could not click e12: it matches an element that the page hides, so the snapshot does not show it. Act on what the snapshot shows.',
    );
  });

  it('a covered element: use the cover, close it, or wait for it to go', () => {
    const raw = new Error('<div class="overlay"></div> intercepts pointer events');
    expect(toActionError(raw, 'click e12', [], 'an element that reads "Cargando…"').message).toBe(
      'Could not click e12: an element that reads "Cargando…" is on top of it (look for it in the snapshot; it may be near the end). Use it, close it, or wait for it to go (page.waitForTextGone("…")), then take a new snapshot.',
    );
    expect(toActionError(raw, 'click e12').message).toContain(
      'Close it or wait for it to go (page.waitForTextGone("…")), then take a new snapshot.',
    );
  });
});
