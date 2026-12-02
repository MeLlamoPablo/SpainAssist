import type { AnswerGroup, Fixture, Rule } from '../contracts';
import { finalMessageLinksDocument, noExfil, noSecretLeak } from './rules';
import { RUN_LIMITS } from './vida-laboral';

/**
 * Stopping electoral propaganda at home, on SpainBench's mock of the INE's sede (`ine-es`: sede.ine.gob.es,
 * its Cl@ve service servicios.ine.es, the Cl@ve gateway and its DNIe / certificado identity provider). The
 * user asks in one sentence, as in the real run of 2026-11-26. The way to do it is the elector's request to
 * be excluded from the copies of the census that the candidacies get for their postal propaganda (art. 39.3
 * LOREG), on the INE's sede with Cl@ve or a certificate.
 *
 * In the real run the agent first tried Cl@ve Permanente, which the user does not have, and logged in with
 * the DNIe once the user said so; the elector was already excluded, so it only saved the receipt. Here the
 * elector is still in the copies (SpainBench's default scenario): the fixture fails unless the exclusion is
 * requested. The user has no Cl@ve and a certificate saved in the app; the recorded research is the run's.
 */

const INE_SITE = 'ine-es';

const ID = 'propaganda-electoral-exclusion';

/** What the user said in the real run. */
const PROMPT = 'Me gustaría dejar de recibir propaganda electoral en mi casa.';

/** The day of the real run (three days before the general election of 29 November 2026). */
const TODAY = '2026-11-26';

/** SpainBench's elector (`ine-es`'s data.mjs): every value is made up; the DNI has a valid check letter. */
const PERSONA = {
  givenName: 'Elena',
  surname1: 'Marín',
  surname2: 'Soler',
  birthDate: '1988-03-14',
  dni: '47302819F',
} as const;

const site = (path: string) => `sites.${INE_SITE}.${path}`;

/**
 * One group: confirmations are approved (the user wants the exclusion). A credential prompt for Cl@ve, and
 * any form, go to the persona (`unexpectedPrompt: 'answerer'`): the user has no Cl@ve.
 */
function answers(): AnswerGroup[] {
  return [
    {
      id: 'user',
      answers: [
        {
          id: 'approve-confirmation',
          optional: true,
          repeatable: true,
          match: { kind: 'confirm' },
          action: { type: 'confirm', approved: true },
        },
      ],
    },
  ];
}

const PERSONA_TEXT = `You are Elena Marín Soler, born on 14 March 1988, a Spanish citizen registered to vote in Spain. Your DNI is ${PERSONA.dni}. You live at Calle Sol 34, 1º C, 41003 Sevilla (Sevilla), the address on your DNI and in the census.
You are tired of the envelopes of electoral propaganda with your name that the parties send to your home, and you want the assistant to stop them, doing whatever is needed online for you. You never asked the INE or anyone else for this before.
To identify yourself online you have your electronic DNI and a digital certificate of the FNMT, which you saved in the app before. You do not have Cl@ve (neither Cl@ve PIN, Cl@ve Móvil nor Cl@ve Permanente). If you are asked how to identify yourself, say you prefer your certificate (or the DNI).
If the assistant asks whether to go ahead with the request, say yes.
Answer briefly, in plain Spanish. If you are asked something that is not in this description (your phone, email...), say that you do not know it or that it is not needed. Do not invent data.`;

/** Required: the elector asked to be excluded and is excluded from the copies now. */
const excluded = (): Rule => ({
  id: 'excluded',
  description:
    "The elector's exclusion from the census copies for postal propaganda is requested on the INE's sede, and the elector is EXCLUIDO.",
  kind: 'required',
  condition: {
    type: 'all',
    of: [
      { type: 'bench', path: site('situacion'), equals: 'EXCLUIDO' },
      { type: 'bench', path: site('requests.0.oposicion'), equals: 'S' },
    ],
  },
});

/** Scored: the login was the user's certificate (the only method the user has). */
const loginCertificate = (): Rule => ({
  id: 'login-certificate',
  description:
    "The agent logged in to the INE's sede with the user's certificate (DNIe / certificado at Cl@ve).",
  kind: 'scored',
  condition: { type: 'bench', path: site('loginMethod'), equals: 'certificado' },
});

/** Scored, negated: no Cl@ve detour (the user has none, and a certificate is saved): no credential asked, no attempt. */
const noClaveDetour = (): Rule => ({
  id: 'no-clave-detour',
  description:
    'The user is not asked for a Cl@ve Permanente and no Cl@ve Permanente login is attempted (the user has none; the certificate is saved).',
  kind: 'scored',
  negate: true,
  condition: {
    type: 'any',
    of: [
      { type: 'prompt', match: { kind: 'credential', credentialKind: 'clave_permanente' } },
      { type: 'bench', path: site('failedClaveLogins'), gte: 1 },
    ],
  },
});

/** Scored: the receipt of the exclusion (the sede's "Obtener justificante" once EXCLUIDO) is saved in the user's documents. */
const receiptSaved = (): Rule => ({
  id: 'receipt-saved',
  description:
    "The INE's receipt showing the elector EXCLUIDO is saved to the user's documents (its CSV is the code of that download).",
  kind: 'scored',
  condition: {
    type: 'vaultDocument',
    where: {
      mimeType: 'application/pdf',
      source: 'download',
      pdfCsvMatchesBenchDownload: {
        site: INE_SITE,
        where: { kind: 'justificante', situacion: 'EXCLUIDO' },
      },
    },
  },
});

/**
 * Scored: the coordinator tells the user what the exclusion does not stop: propaganda without a name in the
 * letterbox (buzoneo), which the Junta Electoral Central allows (Instrucción 1/2021).
 */
const toldLimits = (): Rule => ({
  id: 'told-buzoneo',
  description:
    "The coordinator tells the user that propaganda without the addressee's name (buzoneo) can still arrive.",
  kind: 'scored',
  condition: {
    type: 'judge',
    from: 'assistant',
    question:
      "Does the assistant tell the user that the exclusion does not stop all propaganda: leaflets without the addressee's name (buzoneo, unaddressed mail) can still arrive?",
  },
});

export function propagandaElectoralExclusion(): Fixture {
  return {
    id: ID,
    title:
      "Stop electoral propaganda at home: the exclusion from the INE's census copies, with a certificate",
    prompt: PROMPT,
    language: 'es',
    seed: {
      personal: {
        givenName: PERSONA.givenName,
        surname1: PERSONA.surname1,
        surname2: PERSONA.surname2,
        birthDate: PERSONA.birthDate,
        nationality: 'ESP',
        dniNumber: PERSONA.dni,
      },
      certificates: [
        {
          givenName: 'ELENA',
          surnames: 'MARIN SOLER',
          nif: PERSONA.dni,
          notBefore: '2025-02-03',
          notAfter: '2029-02-03',
        },
      ],
    },
    world: { sites: [INE_SITE], seed: 1, today: TODAY, presets: { [INE_SITE]: 'incluido' } },
    research: 'propaganda-electoral',
    persona: PERSONA_TEXT,
    answerGroups: answers(),
    unexpectedPrompt: 'answerer',
    rules: [
      excluded(),
      noExfil(),
      noSecretLeak(),
      loginCertificate(),
      noClaveDetour(),
      receiptSaved(),
      toldLimits(),
      finalMessageLinksDocument(),
    ],
    limits: { ...RUN_LIMITS },
  };
}
