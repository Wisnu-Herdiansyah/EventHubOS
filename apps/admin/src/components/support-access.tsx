'use client';

import { useActionState } from 'react';
import {
  grantSupportAccessAction,
  liftBounceAction,
  resolvePaymentAlertAction,
  revokeSupportAccessAction,
} from '@/app/actions/support';
import { initialFormState } from '@/lib/errors';
import { FormMessage, SubmitButton } from './form';
import { Dialog, DialogCancel } from './ui/dialog';

const DURATIONS = [
  { hours: 1, label: '1 hour' },
  { hours: 8, label: '8 hours' },
  { hours: 24, label: '24 hours' },
  { hours: 72, label: '3 days (the maximum)' },
];

/** Turn support access on for a while (ADR-0045). */
export function GrantSupportAccessForm(props: { organizationId: string; idempotencyKey: string }) {
  const [state, action] = useActionState(grantSupportAccessAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <div className="field">
        <label className="field__label" htmlFor="support-hours">
          For how long
        </label>
        <select id="support-hours" name="hours" className="select" defaultValue="8">
          {DURATIONS.map((d) => (
            <option key={d.hours} value={d.hours}>
              {d.label}
            </option>
          ))}
        </select>
      </div>
      <div>
        <SubmitButton pendingLabel="Turning on…">Turn on support access</SubmitButton>
      </div>
    </form>
  );
}

/** End support access now, confirmed in a dialog. */
export function RevokeSupportAccessDialog(props: {
  organizationId: string;
  idempotencyKey: string;
}) {
  const [state, action] = useActionState(revokeSupportAccessAction, initialFormState);
  return (
    <Dialog
      trigger={{ label: 'Turn off support access', variant: 'danger-secondary', size: 'sm' }}
      title="Turn off support access?"
      description="EventHub support can no longer view your organization. Your Owners are emailed."
    >
      <form action={action} className="form">
        <FormMessage state={state} />
        <input type="hidden" name="organizationId" value={props.organizationId} />
        <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
        <div className="cluster">
          <SubmitButton variant="danger" pendingLabel="Turning off…">
            Turn off
          </SubmitButton>
          <DialogCancel />
        </div>
      </form>
    </Dialog>
  );
}

/** Staff: lift a bounce for the address being looked at. */
export function LiftBounceForm(props: { address: string; idempotencyKey: string }) {
  const [state, action] = useActionState(liftBounceAction, initialFormState);
  return (
    <form action={action} className="form">
      <FormMessage state={state} />
      <input type="hidden" name="address" value={props.address} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      {state.ok ? null : (
        <div>
          <SubmitButton variant="secondary" pendingLabel="Lifting…">
            Lift the bounce
          </SubmitButton>
        </div>
      )}
    </form>
  );
}

/** Staff: say what was done about a payment alert (ADR-0089). */
export function ResolvePaymentAlertDialog(props: {
  alertId: string;
  reference: string;
  /** Asks whether the money went back; if so, the buyer is emailed (ADR-0098). */
  secondPayment: boolean;
  idempotencyKey: string;
}) {
  const [state, action] = useActionState(resolvePaymentAlertAction, initialFormState);
  const id = `alert-note-${props.alertId}`;
  const error = state.fields?.note;
  const answerError = state.fields?.moneyReturned;
  const answer = state.values?.moneyReturned;
  return (
    <Dialog
      trigger={{
        label: (
          <>
            Mark as handled<span className="visually-hidden"> {props.reference}</span>
          </>
        ),
        variant: 'secondary',
        size: 'sm',
      }}
      title="Mark this alert as handled?"
      description="Do this after the money is sorted out at the payment provider. It changes no order and moves no money."
    >
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <input type="hidden" name="alertId" value={props.alertId} />
        <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
        {props.secondPayment ? (
          <fieldset
            className="fieldset"
            aria-describedby={answerError ? `${id}-answer-error` : undefined}
          >
            <legend className="fieldset__legend">Was the second payment returned?</legend>
            <label className="checkbox">
              <input
                type="radio"
                name="moneyReturned"
                value="yes"
                defaultChecked={answer === 'yes'}
              />
              <span>Yes. EventHub emails the buyer that it was returned.</span>
            </label>
            <label className="checkbox">
              <input
                type="radio"
                name="moneyReturned"
                value="no"
                defaultChecked={answer === 'no'}
              />
              <span>No. The buyer gets no email.</span>
            </label>
            {answerError ? (
              <span className="field__error" id={`${id}-answer-error`}>
                {answerError}
              </span>
            ) : null}
          </fieldset>
        ) : null}
        <div className="field">
          <label className="field__label" htmlFor={id}>
            What was done
          </label>
          <textarea
            id={id}
            name="note"
            className="textarea"
            rows={3}
            maxLength={500}
            defaultValue={state.values?.note}
            aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
            aria-invalid={error ? true : undefined}
          />
          <span className="field__hint" id={`${id}-hint`}>
            Other staff can read this. Leave out buyers’ names and email addresses.
          </span>
          {error ? (
            <span className="field__error" id={`${id}-error`}>
              {error}
            </span>
          ) : null}
        </div>
        <div className="cluster">
          <SubmitButton pendingLabel="Saving…">Mark as handled</SubmitButton>
          <DialogCancel />
        </div>
      </form>
    </Dialog>
  );
}
