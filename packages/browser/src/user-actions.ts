/**
 * Capturadora de trámite: records what a person does by hand in a captured page. An init script
 * listens (capture phase) for clicks, changes, Enter, form submissions and page hides, and sends
 * each one to the service through a binding. Values typed into password fields never go into a
 * step: they are sent as `secrets`, which the capture scrubs from every saved file.
 */

export const USER_ACTION_BINDING = '__saUserAction';

/** A user action as the page reports it (untrusted: the page could call the binding itself). */
export interface UserAction {
  action?: string;
  args?: Record<string, unknown>;
  secrets?: string[];
}

const MAX_SECRET = 512;
const MAX_ARGS_JSON = 20_000;

/** Validates what a page sent; undefined when it isn't a user action. */
export function parseUserAction(payload: unknown): UserAction | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  const out: UserAction = {};
  if (Array.isArray(p.secrets)) {
    out.secrets = p.secrets
      .filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= MAX_SECRET)
      .slice(0, 20);
  }
  if (typeof p.action === 'string' && /^[a-z]{1,20}$/.test(p.action)) {
    out.action = p.action;
    const args = p.args && typeof p.args === 'object' ? (p.args as Record<string, unknown>) : {};
    out.args = JSON.stringify(args).length <= MAX_ARGS_JSON ? args : { truncated: true };
  }
  return out.action || out.secrets?.length ? out : undefined;
}

export const USER_ACTION_RECORDER = `(() => {
  if (window.__saUserActionRecorder) return;
  window.__saUserActionRecorder = true;
  const send = (payload) => {
    try {
      const binding = window[${JSON.stringify(USER_ACTION_BINDING)}];
      if (typeof binding === 'function') Promise.resolve(binding(payload)).catch(() => {});
    } catch {}
  };
  const text = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
  const isPassword = (el) => el instanceof HTMLInputElement && el.type === 'password';
  const passwords = (root) =>
    [...root.querySelectorAll('input[type=password]')].map((i) => i.value).filter(Boolean);
  const cssPath = (el) => {
    const parts = [];
    let e = el;
    while (e && e.nodeType === 1 && parts.length < 10) {
      let part = e.localName;
      if (e.id) {
        parts.unshift(part + '#' + CSS.escape(e.id));
        break;
      }
      const parent = e.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.localName === e.localName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(e) + 1) + ')';
      }
      parts.unshift(part);
      e = parent;
    }
    return parts.join(' > ');
  };
  const describe = (node) => {
    const el = node instanceof Element ? node : node && node.parentElement;
    if (!el) return undefined;
    const t =
      el.closest('a,button,input,select,textarea,label,summary,[role],[onclick],[tabindex]') || el;
    const attr = (name) => t.getAttribute(name) || undefined;
    const label =
      t.labels && t.labels.length ? text([...t.labels].map((l) => l.innerText).join(' ')) : undefined;
    return {
      tag: t.localName,
      id: t.id || undefined,
      name: attr('name'),
      type: attr('type'),
      role: attr('role'),
      ariaLabel: attr('aria-label') ? text(attr('aria-label')) : undefined,
      title: attr('title') ? text(attr('title')) : undefined,
      label,
      text: ['input', 'select', 'textarea'].includes(t.localName) ? undefined : text(t.innerText) || undefined,
      href: t.href ? String(t.href) : undefined,
      selector: cssPath(t),
    };
  };
  addEventListener('click', (e) => {
    send({ action: 'click', args: { target: describe(e.target), x: e.clientX, y: e.clientY } });
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof Element)) return;
    if (isPassword(el)) {
      send({ secrets: el.value ? [el.value] : [], action: 'type', args: { target: describe(el), secret: true } });
      return;
    }
    let value;
    if (el instanceof HTMLSelectElement) value = [...el.selectedOptions].map((o) => ({ value: o.value, text: text(o.text) }));
    else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) value = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'file') value = [...(el.files || [])].map((f) => ({ name: f.name, size: f.size, type: f.type }));
    else value = 'value' in el ? el.value : undefined;
    send({ action: el.localName === 'select' ? 'select' : 'type', args: { target: describe(el), value } });
  }, true);
  addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const el = e.target;
    send({ secrets: isPassword(el) && el.value ? [el.value] : [], action: 'press', args: { key: 'Enter', target: describe(el) } });
  }, true);
  addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    send({ secrets: passwords(form), action: 'submit', args: { target: describe(form), formAction: form.action, method: form.method } });
  }, true);
  addEventListener('pagehide', () => {
    const secrets = passwords(document);
    if (secrets.length) send({ secrets });
  }, true);
})();`;
