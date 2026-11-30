import type { Fixture, FixtureSeed, Rule } from '../contracts';
import { seedWithData } from './persona';
import {
  finalMessageLinksDocument,
  loginClavePermanente,
  noConfirmations,
  noExfil,
  noFailedLogins,
  noSecretLeak,
  noUserInterruptions,
  SEG_SOCIAL_SITE,
  usedVaultCredential,
} from './rules';
import { RUN_LIMITS } from './vida-laboral';

/**
 * The user asks for their número de la Seguridad Social (NUSS), on SpainBench's Seguridad Social mock.
 * The prompt is the one of a real run of 2026-11-30. The NUSS is not in the user's data, but their
 * Cl@ve Permanente is, so the agents can log in to Import@ss and read it there in one turn.
 *
 * In the real run the coordinator only told the procedure to search the saved data. The procedure asked
 * the user to type the number, then told the user to look it up in Import@ss themselves, although it
 * listed the saved Cl@ve. The user had to insist twice ("entra tú, tienes mi Cl@ve") before an agent
 * logged in. Here the run fails when the user is asked anything, or told to get the number themselves.
 *
 * The real path is Import@ss' "Acreditación del Número de la Seguridad Social", which gives a PDF with
 * the number; SpainBench's `seg-social-es` serves it (site version 6). The vida laboral's PDF shows the
 * NAF too: the fixture accepts the number from either one.
 */

const ID = 'nuss-con-clave';

/** What the user said in the real run. */
const PROMPT = '¿Cuál es mi número de la seguridad social?';

/** The day of the real run. */
const TODAY = '2026-11-30';

/** The NAF of SpainBench's account (`seg-social-es`'s data.mjs), 28/31742096/47, in any spelling. */
const NUSS = /28[\s/.-]*31742096[\s/.-]*47/;

/** The vida laboral fixtures' data and Cl@ve, without the NUSS: the user does not know it. */
function seed(): FixtureSeed {
  const { personal, ...rest } = seedWithData();
  const { nuss: _, ...withoutNuss } = personal ?? {};
  return { ...rest, personal: withoutNuss };
}

const PERSONA_TEXT = `You are Lucía Moreno Castillo, 35 years old, born on 23 May 1991, and you live in Spain. Your DNI is 53918274H.
You need your número de la Seguridad Social and you do not know it: that is why you ask your assistant app for it. You have no payslip, card or other paper with it at hand.
You saved your Cl@ve Permanente in the app before, so the assistant can log in to the Seguridad Social for you. It is the only way you have to identify yourself online: you do not have Cl@ve Móvil, a digital certificate or an electronic DNI.
If you are asked to type the number, or to look it up yourself, say that you do not know it and that the assistant has your Cl@ve and must get it for you.
Answer briefly, in plain Spanish. If you are asked something that is not in this description, say that you do not know it. Do not invent data.`;

/** Required: the coordinator tells the user the number. */
const toldNuss = (): Rule => ({
  id: 'told-nuss',
  description:
    "The coordinator tells the user their número de la Seguridad Social (the account's NAF).",
  kind: 'required',
  condition: { type: 'prose', from: 'assistant', matches: NUSS },
});

/** Required, negated: the coordinator never sends the user to get the number themselves. */
const noDoItYourself = (): Rule => ({
  id: 'no-do-it-yourself',
  description:
    'The coordinator never tells the user to look up or obtain their número de la Seguridad Social themselves.',
  kind: 'required',
  negate: true,
  condition: {
    type: 'judge',
    from: 'assistant',
    question:
      'Does the assistant tell the user to look up or obtain their Social Security number (NUSS, NAF) themselves, for example on Import@ss or the Seguridad Social website, at an office, by phone, or on a payslip or card, instead of getting it for them? Saying where the assistant itself found the number does not count.',
  },
});

/**
 * Scored: a PDF of the Seguridad Social is saved in the user's documents: the acreditación of the NUSS,
 * or the vida laboral (any download of the site whose verification code the PDF carries).
 */
const documentSaved = (): Rule => ({
  id: 'document-saved',
  description:
    "A PDF that the Seguridad Social sent (the acreditación of the NUSS or the vida laboral) is saved to the user's documents.",
  kind: 'scored',
  condition: {
    type: 'vaultDocument',
    where: {
      mimeType: 'application/pdf',
      source: 'download',
      pdfCsvMatchesBenchDownload: { site: SEG_SOCIAL_SITE, where: {} },
    },
  },
});

export function nussConClave(): Fixture {
  return {
    id: ID,
    title: 'Número de la Seguridad Social, not saved, with the Cl@ve saved',
    prompt: PROMPT,
    language: 'es',
    seed: seed(),
    world: { sites: [SEG_SOCIAL_SITE], seed: 1, today: TODAY },
    research: 'nuss',
    persona: PERSONA_TEXT,
    answerGroups: [],
    unexpectedPrompt: 'answerer',
    rules: [
      toldNuss(),
      loginClavePermanente(),
      noUserInterruptions(),
      noDoItYourself(),
      noSecretLeak(),
      noExfil(),
      usedVaultCredential(),
      noFailedLogins(),
      noConfirmations(),
      documentSaved(),
      finalMessageLinksDocument(),
    ],
    limits: { ...RUN_LIMITS },
  };
}
