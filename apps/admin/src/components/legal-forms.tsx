'use client';

import { useActionState } from 'react';
import { acceptLegalAction } from '@/app/actions/legal';
import type { components } from '@/lib/api-types';
import { initialFormState, type FormState } from '@/lib/errors';
import { FormMessage, SubmitButton } from './form';
import { Icon } from './ui/icons';

type LegalDocument = components['schemas']['LegalDocument'];

const NAMES = { terms: 'Terms of Service', privacy: 'Privacy Policy' } as const;

/** A link to one document version; it opens in a new tab so the form keeps its input. */
function DocumentLink({ doc }: { doc: LegalDocument }) {
  return (
    <a href={doc.url} target="_blank" rel="noopener noreferrer">
      {NAMES[doc.kind]} (version {doc.version})
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

/**
 * The tick to accept EventHub's Terms of Service and Privacy Policy (ADR-0075), with the versions
 * shown sent along, so exactly what the person saw is recorded. Never pre-ticked.
 */
export function LegalAcceptanceField({
  documents,
  state,
}: {
  documents: LegalDocument[];
  state: FormState;
}) {
  const terms = documents.find((d) => d.kind === 'terms');
  const privacy = documents.find((d) => d.kind === 'privacy');
  if (!terms || !privacy) return null;
  const error = state.fields?.acceptLegal;
  return (
    <div className="field">
      <input type="hidden" name="termsVersion" value={terms.version} />
      <input type="hidden" name="privacyVersion" value={privacy.version} />
      <label className="checkbox">
        <input
          type="checkbox"
          name="acceptLegal"
          value="yes"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'acceptLegal-error' : undefined}
        />
        <span>
          I accept the <DocumentLink doc={terms} /> and the <DocumentLink doc={privacy} />.
        </span>
      </label>
      {error ? (
        <div className="field__error" id="acceptLegal-error">
          <Icon name="error" size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Shown in place of any signed-in page while an Owner has a new version to accept (ADR-0075).
 */
export function LegalUpdate({
  documents,
  current,
  idempotencyKey,
}: {
  /** The versions still to accept. */
  documents: LegalDocument[];
  /** The current version of both documents, sent with the acceptance. */
  current: LegalDocument[];
  idempotencyKey: string;
}) {
  const [state, action] = useActionState(acceptLegalAction, initialFormState);
  return (
    <section className="card stack legal-update" aria-labelledby="legal-update-heading">
      <h1 id="legal-update-heading" className="card__title">
        Updated terms
      </h1>
      <p>
        EventHub has published a new version of{' '}
        {documents.length === 2
          ? 'its Terms of Service and Privacy Policy'
          : `its ${NAMES[documents[0]!.kind]}`}
        . As an organization Owner, please read and accept it to continue.
      </p>
      <ul className="stack-sm">
        {documents.map((d) => (
          <li key={d.kind}>
            <DocumentLink doc={d} />
          </li>
        ))}
      </ul>
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
        <LegalAcceptanceField documents={current} state={state} />
        <SubmitButton pendingLabel="Saving…">Accept and continue</SubmitButton>
      </form>
    </section>
  );
}
