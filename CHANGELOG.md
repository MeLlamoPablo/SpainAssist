# Changelog

What changed in each release of Spain Assist, newest first. Built from the commit history
(`git log vA..vB`); each line names its commits.

## 0.5.5 (2026-12-02)

What changed since 0.5.4. Only the desktop app ships this version; the phone app stays at 0.5.3.

### App

- **Agents type the captcha the user reads.** A captcha the user types in the app answers
  "done", with the characters as the note, so the agent types the code instead of stopping.
  (40028888)

### Maintenance

- Servers: the proxy refuses every /openrouter path but the decider's. (cd7d4a60)
- Version 0.5.5 everywhere.

## 0.5.4 (2026-12-02)

What changed since 0.5.3.

### App

- **Agents check before they submit or pay.** A procedure's plan can have agents-only steps
  (a free report, debts, charges, a precondition). The agent follows the plan as its
  checklist, and the app refuses a submission or a payment while a check before it is not
  done. (03f12c4e, 26f7ccea)
- **Agents see a page's dialogs.** A page's alert, confirm or prompt stays open until the
  agent answers it, so the agent no longer misses a message such as "Debe leer las
  condiciones". (e11a01eb, f975a4be)
- **The user's questions wait for the user.** An agent that asks the user something waits for
  the answer, so the coordinator no longer relays a report next to the question. (30f179f5,
  cd873f6b)
- **Agents ask less for saved data.** The agent's first message lists what Mis datos holds
  (keys, document names, credential kinds), and agents read it before their first form.
  (31794dc7, 1db00f22)
- **Vouchers run GPT-6.1 Terra.** (57909b70)
- **Smaller fixes:**
  - A click on a saved value in Mis datos copies it. (b2e1193d)
  - Every form the agent shows has a way out. (fcfe8959)
  - Refilling a PDF replaces the agent's draft instead of saving a copy. (e231bcdd)
  - Login pages that submit themselves no longer cost the agent one turn per page.
    (1b1c8c26)
  - The app reports an inline PDF also when Chromium's viewer starts late. (6cdcfe35)
  - Agents get clearer errors from the browser, the vault and their modules. (c2d585e5,
    465aeba5, 28d12a1a, e40df27e and 18 more)

### Maintenance

- Codemode: modules accept TypeScript syntax; the sandbox has Intl and more of Playwright's
  locator methods; no api.parallelize. (38c2fe73, 6e9a69dc, d5e5452f, 5ea4b50f)
- Dependency upgrades: Electron 45.5.0, Node 24.22.3, hono, node-forge, ws and 20 more npm
  packages; Go 1.27.4; AGP 9.5.2, Ktor 3.6.2, CameraX 1.7.0, Gradle 9.9.2; LiteLLM v1.108.17
  and Postgres 17.12 for the servers. (0a892be1, 96b93710, 96c72a5f, 93513796, 78ca43e7 and
  5 more)
- Eval: a judge model, new fixtures and personas, and suite --repeat and --parallel.
  (078dc66c, 8656a13c and 40 more)
- Version 0.5.4 everywhere.

## 0.5.3 (2026-11-26)

The desktop app goes from 0.5.1 to 0.5.3, to align with the phone app, which already shipped
0.5.2 (Android library updates only). What changed since 0.5.1.

### App

- **Certificates only where a site uses them.** The agent uses a certificate or the DNI only
  inside `page.withCertificate`, which names the certificate. The app asks the user only when a
  site uses it, and the certificate goes off when the block ends, so the DNI approval on the
  phone no longer stays open after the agent finishes. Signatures name their certificate too, so
  the certificate picker is gone; the agent asks which certificate when the user has several.
  (99919748, 4fd14e56, 4dfb1424, 9fe5c5b1, 43e2de49, 6c642b0f)
- **DNIe asks less.** The app keeps a typed PIN in memory until the card accepts it, saves the
  CAN the card accepts in Mis datos, and waits 90 s (was 30 s) before an idle phone approval
  ends. (c53a729b, b3230387, d3057cb7)
- **Agents finish more procedures.** Agents accept a site's terms, privacy notices and cookie
  banners themselves. Forms with no way to close them, or with empty handlers, fail before the
  user sees them. (5226db1e, e2978b01, d7ff53e8)
- **Smaller fixes:**
  - The app no longer speaks in the first person. (35dd20cf)
  - The chat caret stops when a message's text stops arriving. (aa780128)
  - Feedback no longer redacts the municipality or the birthplace. (69d0e0c2, 4656ef9f)
  - Shorter Exa web search text in Settings. (418c3b69)

### Phone app

- The phone keeps the card open for all the requests of one certificate block, so the user
  holds the DNI once (companion protocol 7; older phone apps sign as before). (4fd14e56)
- The phone waits 180 s (was 60 s) for the next item to sign. (d3057cb7)
- The app no longer speaks as "we". (8b7dc748)
- 0.5.2: kotlinx-serialization 1.13.0 and Gradle 9.9.1. (2978a434)

### Maintenance

- Trace viewer: the search box finds a span by its run id or tool call id. (eb8ba1be)
- Version 0.5.3 everywhere, the phone app included.

## 0.5.1 (2026-11-24)

Installed apps update to it, except on macOS: 0.3.0 to 0.5.0 on macOS can't update themselves,
so Mac users download 0.5.1 once by hand. The phone app goes from 0.3.5 to 0.5.1, to align with
the desktop. What changed since 0.5.0.

### App

- **macOS updates work again.** The macOS app now knows where its updates come from; 0.3.0 to
  0.5.0 shipped without it. (c2466ba)
- **The phone app's updates.** While Google Play reviews the phone app, the relay offers its APK
  on a download page, and the desktop app shows a QR to it when the paired phone's app is out of
  date. A DNI request offers the update first, and can go on without it. (14f22a6, 843bc93,
  f3594a1, 274bec0, 293f514, c6516bc)
- **English all the way.** Agents write for English users in English: their prompts' examples
  follow the app's language, they say "My data", and saved-data notices use the app's
  language. (8de2ff6, 45baf21)
- **Smaller fixes:**
  - Agents choose documents by name, never by id, so they no longer upload the wrong one.
    (8730879)
  - The agent's browser no longer makes macOS show "Chrome for Testing" notification banners.
    (ded8d0c)
  - Every warning and error the app logs goes to the error reports, not only crashes. (44b8cad)

### Phone app

- Phones without NFC can install the app; the start screen says the phone has no NFC.
  (7ae30d5)
- The APK that Google Play signs is attached to each Android release. (c8b5af7, c928092)

### Maintenance

- Codemode: one queue per run for api.parallelize, 10 at once. (3eb7cad)
- Run traces and a trace viewer for agents, runs, the browser and eval runs; SpainBench scores
  harms below 0 and records the browser on every run. (50885ab, d992985 and 19 more)
- CI: the highest desktop tag always takes the Latest release, and suites that flake on slow
  runners run once more. (d40ace8, 5fcb17a)
- Version 0.5.1 everywhere, the phone app included.

## 0.5.0 (2026-11-20)

Installed apps update to it. What changed since 0.4.0.

### App

- **Signing PDFs with no website.** Ask the assistant to sign a document and you place the
  visible signature on a preview of the page, then approve it; it signs with your certificate or
  DNI. Signatures are PAdES-B-LT, with a certified time from a timestamp authority, so they stay
  verifiable after the certificate expires. Mis documentos marks signed documents "Firmado", and
  on hover says who signed, when and with which certificate. (50a26ea, 9f0948d, e09d4a9, 34aa98b,
  418b8b7, 26de8e7, 72db51d, f016daa, c97018d, d54781e, 366099a)
- **Filling in PDF forms.** Agents fill in a PDF form the way you would with a pen, pointing at
  each blank on the page, and give you a filled copy. They can also read and look at a PDF's
  pages. (a90d833, 393bce9)
- **Documents written for you.** Agents write documents such as a private loan contract as a
  PDF, with blanks you can fill in and signature blocks side by side. They research first what
  the document legally requires, in an earlier step, and follow it. (85a26d6, fd07aed, f7c5eca,
  9b16e19, 3019ff2, ee32f04)
- **Agents remember their work.** What an agent asked you and found stays with it, so a step it
  retries doesn't ask again or redo a search; a document it writes lands on its procedure card,
  and a procedure is no longer split into two cards. (5a077db)
- **Smaller fixes:**
  - An agent's form shows a follow-up field only for the answer that needs it. (77f4f63)
  - Date fields show their calendar icon in dark mode. (e35468b)
  - Dates typed day first (20/11/2026) are saved to Mis datos, and an agent hears when an answer
    of yours couldn't be saved. (533f513)
  - Agents no longer mix up the documents and pages they look at: each image comes with a
    caption. (41f7760)
  - An agent that tries to use a page before opening one is told how to open it. (16667b2)

### Agents and costs

- ChatGPT procedures, the scanner and research run on gpt-6.2-sol first; deep research on
  gpt-6.2-astra. (7460133)

### Maintenance

- Dependencies upgraded up to medium risk: Electron 45.2 (Chromium 156), pi 1.5. (ef4ce35)
- SpainBench: EX-15 form-filling scenarios, slim browser snapshots, and sturdier runs (the
  answerer retries a failed model call). (431b645, 78312e1, 36e6a96, 0c59796, 3707ba9, a9cc470,
  e0cf0cb, 12ab17e, 0032559)
- CI is green again: the phone's test vectors were regenerated after the signature changes.
  (d4c4026, e2dd04a)
- Version 0.5.0 everywhere except the phone app.

## 0.4.0 (2026-11-14)

Installed apps update to it. What changed since 0.3.3.

### App

- **A new assistant.** The assistant in the chat now only talks with you and hands the work to
  background agents, which research, ask you in their own interfaces and create the procedures
  once they know which apply. Agents drive the sites with short programs that can pause and
  resume, so a procedure that waits for you or for the administration picks up where it was.
  "Mis trámites" is redesigned: simpler procedure cards, and a meter showing what the agents are
  doing. The chat starts a new conversation; the earlier one stays visible. (65f167f, e1c2866,
  66de54c, 285a161, c8c1af3)
- **The browser works out of sight.** The agent's browser now runs headless, and opens a visible
  window only for sites that refuse a headless one. "Abrir navegador" shows you the page live, and
  you can click and type in it; captchas come with the page's picture, and you can type the
  characters on the card. (a22330b)
- **Certificates:**
  - The app requests and installs FNMT certificates itself, replacing FNMT's Configurador. The
    certificate saves itself to Mis datos; a pending request is listed there, says to complete
    it from Spain Assist, and can be discarded only once it is 30 days old. (73a4423, 9cc1474,
    b02fd88, da01748)
  - On macOS, FNMT certificates already in the keychain are found and listed as "Externo"; their
    keys stay in the keychain and each use asks first. A certificate in Mis datos can be moved to
    the keychain, downloaded as a password-protected .p12, or dropped onto the card as a
    .p12/.pfx file. The move dialog links to Acceso a Llaveros, where the keychain's
    certificates are managed. (6e31e46, ddd32b3, 3d1f45a, 39a9263, 2fbb145)
  - On Windows, FNMT certificates in the user's certificate store are found and listed as
    "Externo" too, and the app signs with them there; the label opens the store's manager. A
    certificate in Mis datos can't be moved there: import its downloaded .p12 instead. (b907520)
  - Signatures carry the certificate's serial number, which Java verifiers require (Correos' voto
    por correo failed after signing), and Correos' certificate login no longer stops at Chromium's
    own certificate picker. (a0b7d05, f898402)
- **Your data:** what you type in an agent's form goes to Mis datos by itself, and documents you
  attach get a readable name instead of the camera's (IMG_2034.jpg). (8df75d0, c0a90ca)
- **Working on your behalf:** the assistant signs and acts in your name when you ask (also for
  someone sitting with you), passes corrections to a running procedure without starting it over,
  and never writes to the administration to settle a doubt unless you ask. (f1e1acb, 06a3bf8,
  038498f, 658bc46, 274da4c, b1b89f2)
- **ChatGPT:** when OpenAI ends the ChatGPT sign-in, the app says so and offers to sign in again,
  instead of failing every run. Procedures use less of the ChatGPT plan (gpt-6.1-terra, high
  thinking instead of max). (9e3097a, aa85d16, f8c174a)
- **Smaller fixes:**
  - A message linking a document that wasn't saved is written again with the right link.
    (b07b31e, dbe0d8b)
  - Procedure details get a download button next to each document. (dfad385)
  - Requirements are have, missing or not needed, never "por confirmar". (5f3ec76, 9fd6d68)
  - Signature and confirmation cards are shorter: no format, fingerprint or server lines.
    (a27893b, 957e5d5, 5fbb2cf, 8ecaece)
  - A click on a covered button fails in 2.5 s, saying what covers it. (2779092, 570e717)
  - The browser's blank startup window is minimized at once. (598f427)
  - A PDF downloaded in an earlier run of a procedure is no longer lost to the agent, and one
    shown again is no longer taken for an empty page. (830d175)
  - What you type in a form that came back after a restart reaches the agent at once, not up
    to 25 s later. (b3ba03e)

### Agents and costs

- Live scans reuse their prompt cache; context is compacted only when it fills up, at
  per-role limits. (bcf1ee2, 2025fe8, 659e57c)
- Session files record model switches and what ChatGPT web research spends. (94f642a, e191fe0)
- Calls to the app retry once when the app closed the connection they reused. (55e377a)

### Maintenance

- CI is green again: the phone's test vectors, an OpenSSL 3 check and a lint error were fixed. (2b88fc4, be0235e)
- SpainBench: new ILP-signing and 790-012 scenarios, runs on the new assistant, and fewer false
  leaks. The playground shows the new agents' interfaces. (5d9adf0, 35fc9f6, 1d60876, 5a198d5)
- Version 0.4.0 everywhere except the phone app.

## 0.3.3 (2026-10-30)

Installed apps update to it. What changed since 0.3.2.

### App

- **The assistant's browser works again on Windows and Linux.** In 0.3.2 it closed by itself
  right after every launch, so procedures saw a browser open and close over and over without
  showing anything. It now keeps running, minimized, for as long as the app needs it, and a
  browser that keeps closing at once is no longer relaunched in a loop. Temporary browser
  profiles are deleted once the browser exits. (69133f8, 16ea474)
- **Windows:**
  - Saving or deleting a file waits a moment when an antivirus, the search indexer or a backup
    tool briefly holds it, instead of failing. (b37a13f)
  - Documents and downloads always get names that Windows accepts ("CON.pdf", a trailing dot,
    names that are too long), also when they were saved on a Mac. (58328a2)
  - The Microsoft Store version finds the GitHub version's install when the Windows user
    folder has accents (for example `C:\Users\José`), so it can bring its data over.
    (39579da)
  - A connection the sede refuses or resets is reported as such in any Windows language.
    (8df82c4)
- **The first screenshot of a procedure** is no longer missing when the browser has only just
  started. (5a36c3e)
- **Signing:** data that holds a fragment of XML (such as a PDF's metadata) is signed as binary
  data, as AutoFirma does, instead of as just that fragment. (9e01755)
- **DNI with the phone, early access:** the assistant must name the site that asks for the DNI
  before you are asked to approve a login. Shorter texts that say "DNI" throughout, the PIN help
  folds out, pairing shows a branded QR code and closes itself once the phone connects, and
  deleting a saved DNI no longer asks for confirmation. (4e09680, 245fa03, bda5175, 2819014,
  501b1ba)
- **Procedures:** their requirements and summary can be selected and copied, the details toggle
  always says "Detalles", and a procedure waiting on the administration no longer repeats it
  next to its next step. (fc353a4, 87f572d, 9dfc41d)
- **Exportar historial** adds the app's technical logs to the zip, so a bug report shows what
  the app did. (37fbf0f)
- **Electron 44.10.0**, which distrusts the compromised eMudhra intermediate certificates, and
  dependencies upgraded. (c5cd452, 1bdffae)

### Releases

- A release builds nothing until CI passed for its commit, and CI now also runs the browser
  headed on Linux and Windows and the unit tests on Windows. Each installer is installed and
  runs the app's new `--self-test` (its browser must start headed with a CRLSet, outlive its
  windows and open a second session; the sidecar must proxy) before anything is published.
  (6dbce2a, 24a85f2, 6f88ad8, 9daffb6, 9117269)
- Desktop and Android release independently (`vX.Y.Z` and `android/vX.Y.Z` tags); Android
  builds upload to Google Play, and Store and Play submissions are safe to retry. (16b74af,
  70105ef, 5ab38e4, 9fd0604, 226d241, d150fbd, 39761e9, 76167e6, 180d6f1)

### Services and maintenance

- Relay: verified Android pairing links, and a redesigned landing page.
  (909b059, a01b7a1)
- Version 0.3.3 everywhere except the phone app.

## 0.3.2 (2026-10-21)

Installed apps update to it. What changed since 0.3.1.

### App

- **Revoked certificates are refused, including eMudhra's leaked keys.** The assistant's
  browser accepted sites signed with the eight eMudhra intermediate keys leaked in October 2026,
  which Chrome had blocked within hours. The app now downloads Chrome's list of revoked
  certificates and blocked keys (its CRLSet) from Google at startup and every 6 hours, and the
  assistant's browser enforces it; opening that browser takes about 5 s longer. The app's own
  connections (our servers, AI providers, the window) refuse the same keys. The download sends
  no personal data. (04092b5, b48c09b)
- **The assistant's browser is Chromium 156** (was 153), with Playwright 1.64.1. (1128ddb)

## 0.3.1 (2026-10-21)

Installed apps update to it. What changed since 0.3.0.

### App

- **Microsoft Store version:** the package now declares Windows 10 1809 as its minimum, which
  the Store requires (it rejected 0.3.0's package). (dd53265)
- **ChatGPT Go** accounts work: the app names Go as the minimum plan instead of Plus or Pro.
  (5640e87)
- **DNIe with the phone, early access:** when the DNIe is in early access, Mis datos shows an
  "Acceso anticipado" card that asks for an invitation; enabling it saves the DNIe, and the
  assistant offers it while one is saved. (33a2efe, 6f41a52, 528e8bf, 67faa45)

### Releases

- macOS arm64 builds and packages on macos-26, the GitHub release no longer adds
  auto-generated notes, and the flag icon asset passes Biome. (78484d9, 666eb2b, 46035e2,
  fab3f39)

## 0.3.0 (2026-10-21)

Installed apps update to it, except on macOS (below). What changed since 0.3.0-beta; with
0.3.0-beta's list, everything since 0.2.1.

### App

- **macOS: signed, notarized and self-updating.** The app and its DMG are signed with our
  Developer ID and notarized by Apple, so macOS opens them without warnings, and the app now
  updates itself. Copies from before 0.3.0 can't update to it: download it once. On the first
  start, macOS may ask once for your login password to unlock the app's saved data. (33c6d5d,
  a608bd0, 88e4934)
- **macOS: a new installer.** The DMG has a new design, and the app installs itself in
  Applications on its first start, then offers to move the installer to the Trash. A new app
  icon that fills the macOS 26 shape. (e6fb7be, cecf9b1, 575dfb4, 96fff34, 0e1fb4d, 3be6b9b,
  dceb8ff, 93b1b38, 5ffd2a2)
- **Windows and Linux: no system title bar.** The app's own header is the title bar, with the
  window buttons (and Snap Layouts) blended in, in light and dark mode. (06e845c)
- **Microsoft Store version:** while the GitHub version is installed, it asks you to uninstall
  that one first, then brings its data over and restarts. (6d1dcec, d61977b)
- **Appointments:** when a site offers several free slots, the app shows them in a picker, one
  column per day, and you choose one or ask it to look for more. (2226670, f989a33, 20ed35e,
  04adce3, f242251)
- **Cl@ve Permanente logins** fill in your saved DNI/NIE and password in one step, and ask you
  in the app when nothing is saved; the password is never asked for on its own. Passwords of
  other sites are typed once and never saved. (365f351, 0500f1e, c4e7d41)
- **Signing follows the site's certificate filters**, as AutoFirma does, and the phone now sends
  both DNIe certificates, so sites that ask for the authentication certificate work too.
  (dc23d99)
- **Sites that ask for a client certificate** no longer open Chromium's own certificate picker
  on Windows, which left the login stuck. (df99c2d)
- **ChatGPT Go and Plus accounts** work: procedures, the assistant, research and the document
  scanner use a model the account's plan offers, instead of failing on one it doesn't. The
  models each role uses come from a file in the repository, so they can change without a new
  release. (bb066d0, b850001, b0bf25c, 358a521, e16b9ae, dbc9953, e9420c3)
- **Settings:** error reports follow the anonymous sharing switch, and turning off anonymous
  community learnings asks first. (4f83ac9, f0bd533, f44d941)

### Phone app

- The QR scanner no longer crashes in release builds. (e5d49c7)
- The "⋯" menu shows on the dark theme. (4b4230e)

### Services and maintenance

- Feedback server: learnings are shared with agents only once a maintainer approves them; the
  feature flag that turned it on is gone. (26dd94e, 7e81e98)
- LiteLLM refreshes OpenRouter prices when a model is missing from its list. (dffd7d3, 5b06b2e)
- The key server reads the models file and redeploys when it changes. (e9420c3, f8e92a1)
- Relay: a 1 GB memory limit. (081393d)
- Release signing: Apple certificate and API key in GitHub Actions secrets through Terraform,
  and the Android upload key. (342d561, 7b82101, 2f6bfb5, e62524b)
- SpainBench: document dates are no longer leak canaries. (022db05)
- Version 0.3.0 everywhere except the phone app. (479a8e2)

## 0.3.0-beta (2026-10-18)

A prerelease: GitHub Releases only, installed apps don't update to it.

### App

- **Windows: Microsoft Store package.** The Windows build also makes an MSIX for the Store, and
  every installer now bundles its Chromium instead of downloading it on first use. On its first
  start, the Store version offers to copy the data of an existing installation. (1be994d,
  6de26e0, 9bd17eb, 8b0d532)
- **Error reports.** Errors (only errors, scrubbed of personal data and home folder paths) go to
  our own GlitchTip server. On by default; you can turn them off in Settings. (4633262)
- **Safer DNIe pairing.** The pairing QR works only once: after the first connection the phone
  uses a secret of its own, so a leaked link can't receive your CAN and PIN. (607029a)
- **DNIe with the phone, more reliable:**
  - The DNIe card asks you to open Spain Assist on the phone, and waits up to 10 minutes for it.
    (a532c98)
  - It says when the phone app or this app is outdated, when the link server can't be reached,
    and why a pairing ended. (e5ca005, 90701f3, b669b78)
  - A server restart no longer ends a pairing or leaves a request stuck. (e499d99, 2903012)
  - DNIe signatures and logins carry the card's full certificate chain. (b9ca7bf)
- **Signatures use SHA-256** when a site asks for SHA-1 and the data is available. (0a26d14)
- **Signing out of ChatGPT** also ends the session at OpenAI. (44769de)
- **The certificate error page** follows the app's language. (fb06c53)
- **The document scanner** screens frames again: its model had been retired, so every scan
  skipped screening. (8e16c21)
- **Settings:** the anonymous data switch is always shown, with clearer copy; the voucher card
  drops the server sentence. (9b9f024, 2c8f4fe, 31d50e9)
- **The assistant's browser** waits for a tab a click opens before looking at the page.
  (6b79547, a271a9f)

### Services and maintenance

- The backend moved to spainassist.es; released apps keep working on the old addresses.
  (feb790e, 3931714, 5b2b5e0, dfe4f8a)
- Relay: caps on total connections and total buffered data, so one burst can't take every
  pairing down. (fa67bf5, dcf0422)
- Feedback server: votes are deleted once they stop counting, as the privacy policy says.
  (26c0943)
- Feature flags can target an OS, CPU and install channel. (0f96927, 471c261, 51a21d8)
- Google Workspace mail for spainassist.es. (8bdd11f, 41ac3bd)
- CI on every push and pull request, and a weekly Chromium security update. (a99e8ee, cfc415d,
  1e76af6, 558545a, 7771abb)
- Agent: scripts' web requests go through the same host checks as page fetches. (a087a65,
  0a7a36e)
- SpainBench eval suite and browser capture mode for building mock sites (development only).
  (aab8d02, c1b2dc0)
- knip, and unused code removed. (40b9fd7)
- Version 0.3.0-beta everywhere except the phone app, which is released on its own
  (`mobile-v*` tags). (d8d29de)

## 0.2.1 (2026-10-13)

### App

- **Web research needs no key.** With your own API key or a custom endpoint, research now uses
  Exa's free tier through its hosted MCP server. An Exa key is optional and only raises the
  limits; Settings no longer warns that it is missing.

### Maintenance

- Version 0.2.1 everywhere, Android version code 4.

## 0.2.0 (2026-10-13)

### App

- **Certificates on more official websites.** The list of sites where your certificate or DNIe
  can log in now covers big municipalities, diputaciones and the shared platforms most town
  halls use for their sede (`dival.es`, `sedelectronica.es`…): 213 entries. (5a77369)
- **Certificates on websites outside that list, with your OK.** The assistant checks the site in
  at least 3 official sources, then asks you; your answer lasts for that procedure. IP addresses,
  local hosts and non-https sites are always refused. (7056cc2)
- **Web research with your own API key or a custom endpoint**, using your own Exa key (added in
  Settings). No Exa key ships in the app. (904699f, e5d841a)
- **Custom endpoints detect what the model can do**: images, reasoning and context size, read
  from the server and editable in Settings. (228c62e)
- **First run follows your system language**: Spanish for es/ca/eu/gl, English otherwise. (dfebf97)
- **Marital status is a dropdown** of the civil statuses Spain recognises. (aa0358e)
- **Dates are filled the Spanish way** (dd/mm/yyyy) from your saved data. (2d37e6b)
- **Document scan:** pick the camera when there are several; the camera step no longer repeats
  the "Upload photo" button. (e29a251, 1a79210)
- **The must-update screen** downloads the new version from spainassist.es instead of GitHub.
  (bef5b4d)

### Services and maintenance

- Feedback admin: maintainers can write new learnings. (75aea4f)
- Voucher admin: codes draw a slashed zero and say they have no O, I, L or U. (9d6c4b2)
- The repository is now `MeLlamoPablo/SpainAssist`; deploys, the deploy key and the webhook were
  moved to it. (f3d9a95, 153fe5d)
- Tests: the providers test waits for the sign-in before cancelling. (564b890)
- Version 0.2.0 everywhere, Android version code 3. (bf11f18)

## 0.1.1 (2026-10-12)

### App

- **DNIe logins:** one phone approval per organisation, and no Touch ID (the phone and the card
  are the second factor); a dropped connection no longer cancels the phone approval.
  (e772649, 3b40668, e96f717, 644b09a)
- **DNIe PIN can be saved** in Mis datos, with shorter PIN form copy. (a8056b7, 731f1e8)
- **Saved documents appear as cards** in the assistant's messages. (6620da1)
- **Linux x64 `.deb`** that updates itself; Windows and Linux lose the File/Edit/View/Window menu
  bar. (0add450, 2097e77, 3dfcbfb)
- **Phone app:** the v2 design on every screen, clearer card copy, debug logging for DNIe flows.
  (fe7926f, 335eef0, 3bd2369, 6b77778)

### Maintenance

- spainassist.es and www point at the Framer website. (3597ade, 3cfbaf5)
- Launch video and research on FNMT's certificate Configurador. (6f7fd52, 666bf25, 58caefd)
- Version 0.1.1. (61592ba)

## 0.1.0 (2026-10-12)

First release. The history before it is squashed into `89c22c9`, so this section summarises the app as it shipped.

- **The assistant** does procedures for you in its own browser: research, forms, appointments,
  signatures and downloads, asking before anything binding.
- **Logins:** Cl@ve Permanente, digital certificates (`.p12`), the DNIe through the phone app
  (CAN and PIN typed only on the desktop, 72-hour pairings), and AutoFirma logins and
  signatures without AutoFirma installed. (c7eaf38, bba8cda)
- **Web research on ChatGPT plans** with OpenAI's hosted web search, at high effort. (ad87b39,
  561fcac, 69bd5f1)
- **Maps:** every eligible place on the map, sorted by distance. (b06736e)
- **Chat links** to parts of the app, and documents in Mis datos link to their procedure.
  (bc93bed, 42778eb, af2ff48)
- **Updates:** auto-update on Windows and a must-update screen driven by the app version.
  (8421cf9, 28eff83, 27e8cfd)
- Releases build installers for macOS and Windows. (2388af5, 76529ec)
