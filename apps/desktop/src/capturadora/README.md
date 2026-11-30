# Capturadora de trámite (throwaway branch)

A small ARKTK-branded app that records a procedure a client does by hand, so that we can build
SpainBench mock sites and evals from it. It lives on the `capturadora` branch only.

## What the client gets

- **Abrir Chrome** opens the bundled Chrome for Testing on one persistent profile
  (`<userData>/profile`). Cookies, storage, IndexedDB, cache, settings and the open tabs (with
  their sessionStorage) stay between launches. **Empezar de cero** deletes the profile.
- Chrome behaves as usual: downloads go to the Downloads folder under their own names, the page's
  dialogs are Chrome's own, PDFs open in Chrome's viewer, and there is no automation bar or other
  Playwright switch that changes behaviour (`launchProfile` in `@sa/browser`).
- Custom handlers only where the client's setup needs them: AutoFirma (`afirma:`) is the
  `@sa/signer` shim, approved in a dialog with a certificate of Mis credenciales; TLS client
  certificate logins go through sa-sidecar with the marked certificate (a dialog asks once per
  host). Mis credenciales lists `.p12`/`.pfx` files the client adds and the OS store's
  certificates.

## What we get

Everything goes to `https://capturas.spainassist.es` (`services/capturadora-collector`,
`infra/capturadora`) as it is saved, so an unfinished capture can already be read:

- a capture run (`@sa/browser` capture mode with `recordUserActions`) 15 s after the client's
  last action and at least every 3 minutes: `actions.jsonl` (the client's clicks, typing,
  selections, submissions, as `user.*` steps, with the HTML of every page), `network.har`, the
  trace, `capture.json`. Values typed into password fields are scrubbed. Personal data is not.
- `events.jsonl` (Chrome opened or closed, certificate requests and consents, signatures,
  downloads), every download, and the app's log.

The collector keeps them under `/data/sa/capturadora/data/<client ip>/<install id>/`.
`infra/capturadora/pull.sh` copies them here and rebuilds each run's `trace.zip`.

## Build and run

- Development: `corepack pnpm --filter @sa/desktop dev:capturadora` (opens windows).
- Windows installer: pushing the branch runs `.github/workflows/capturadora.yml`; download
  `ARKTK-Capturadora-win-x64` from the run's artifacts. It is unsigned: SmartScreen warns once.
- Collector: `infra/capturadora/tf.sh init && infra/capturadora/tf.sh apply` (its own state, in
  `~/.config/spainassist-capturadora`).
