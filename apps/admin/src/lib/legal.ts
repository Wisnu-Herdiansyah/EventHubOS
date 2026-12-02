import type { FormState } from './errors';
import { formText } from './form-data';

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * The versions a person ticked to accept (ADR-0075): `null` when the form showed no documents,
 * `'not_ticked'` when it did and the box was left empty. The versions come from the form, so what
 * was shown is what is recorded; the API refuses them if they are no longer current.
 */
export function acceptedLegal(
  form: FormData,
): { termsVersion: string; privacyVersion: string } | 'not_ticked' | null {
  const termsVersion = formText(form, 'termsVersion');
  const privacyVersion = formText(form, 'privacyVersion');
  if (!VERSION.test(termsVersion) || !VERSION.test(privacyVersion)) return null;
  if (formText(form, 'acceptLegal') !== 'yes') return 'not_ticked';
  return { termsVersion, privacyVersion };
}

export const LEGAL_NOT_TICKED: FormState = {
  ok: false,
  message: 'Check the highlighted fields.',
  fields: { acceptLegal: 'Accept the Terms of Service and Privacy Policy to continue.' },
};
