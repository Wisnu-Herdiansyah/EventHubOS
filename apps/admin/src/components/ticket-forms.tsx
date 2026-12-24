'use client';

import { useActionState } from 'react';
import {
  archiveTicketTypeAction,
  createTicketTypeAction,
  markRepaidAction,
  refundOrderAction,
  turnOnSellingAction,
  updateTicketTypeAction,
} from '@/app/actions/tickets';
import { initialFormState } from '@/lib/errors';
import { Field, FormMessage, SubmitButton, TextArea } from './form';
import { Dialog, DialogCancel } from './ui/dialog';

interface At {
  organizationId: string;
  eventId: string;
  idempotencyKey: string;
}

function Hidden({ organizationId, eventId, idempotencyKey }: At) {
  return (
    <>
      <input type="hidden" name="organizationId" value={organizationId} />
      <input type="hidden" name="eventId" value={eventId} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
    </>
  );
}

/** Creates the organization's seller account with the payment provider (ADR-0081). */
export function TurnOnSellingForm(props: At) {
  const [state, action] = useActionState(turnOnSellingAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <Hidden {...props} />
      <div className="form__actions">
        <SubmitButton pendingLabel="Turning on…">Turn on ticket sales</SubmitButton>
      </div>
    </form>
  );
}

/** Adds a ticket type: name, price in whole rupiah, how many. */
export function AddTicketTypeForm(props: At) {
  const [state, action] = useActionState(createTicketTypeAction, initialFormState);
  return (
    <form action={action} className="form" noValidate aria-labelledby="add-ticket-heading">
      <h3 id="add-ticket-heading" className="section-title">
        Add a ticket type
      </h3>
      <FormMessage state={state} />
      <Hidden {...props} />
      <div className="form__row">
        <Field name="name" id="add-name" label="Name" state={state} required maxLength={80} />
        <Field
          name="priceRupiah"
          id="add-price"
          label="Price (Rp)"
          hint="Whole rupiah, e.g. 150000 or 150.000"
          state={state}
          required
          inputMode="numeric"
          maxLength={20}
        />
        <Field
          name="quantity"
          id="add-quantity"
          label="How many"
          type="number"
          min={1}
          state={state}
          required
          inputMode="numeric"
        />
      </div>
      <div className="form__actions">
        <SubmitButton pendingLabel="Adding…">Add ticket type</SubmitButton>
      </div>
    </form>
  );
}

/** Changes a ticket type; a new price applies to new orders only. */
export function EditTicketTypeForm(
  props: At & {
    ticketTypeId: string;
    version: number;
    name: string;
    priceRupiah: number;
    quantity: number;
    taken: number;
  },
) {
  const [state, action] = useActionState(updateTicketTypeAction, initialFormState);
  const p = `edit-${props.ticketTypeId}`;
  return (
    <details className="ticket-edit" open={state.ok === false ? true : undefined}>
      <summary>
        Edit<span className="visually-hidden"> {props.name}</span>
      </summary>
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <Hidden {...props} />
        <input type="hidden" name="ticketTypeId" value={props.ticketTypeId} />
        <input type="hidden" name="expectedVersion" value={props.version} />
        <Field
          name="name"
          id={`${p}-name`}
          label="Name"
          state={state}
          required
          maxLength={80}
          defaultValue={props.name}
        />
        <Field
          name="priceRupiah"
          id={`${p}-price`}
          label="Price (Rp)"
          hint="Applies to new orders only."
          state={state}
          required
          inputMode="numeric"
          maxLength={20}
          defaultValue={String(props.priceRupiah)}
        />
        <Field
          name="quantity"
          id={`${p}-quantity`}
          label="How many"
          hint={props.taken > 0 ? `At least ${props.taken}: paid or held now.` : undefined}
          type="number"
          min={Math.max(1, props.taken)}
          state={state}
          required
          inputMode="numeric"
          defaultValue={props.quantity}
        />
        <div className="form__actions">
          <SubmitButton size="sm" pendingLabel="Saving…">
            Save<span className="visually-hidden"> {props.name}</span>
          </SubmitButton>
        </div>
      </form>
    </details>
  );
}

/** Stops selling a ticket type; orders already made are kept. */
export function ArchiveTicketTypeForm(props: At & { ticketTypeId: string; name: string }) {
  const [state, action] = useActionState(archiveTicketTypeAction, initialFormState);
  return (
    <form action={action} noValidate>
      <FormMessage state={state} />
      <Hidden {...props} />
      <input type="hidden" name="ticketTypeId" value={props.ticketTypeId} />
      <SubmitButton size="sm" variant="secondary" pendingLabel="Stopping…">
        Stop selling<span className="visually-hidden"> {props.name}</span>
      </SubmitButton>
    </form>
  );
}

/**
 * Refunds a whole order (ADR-0083), confirmed in a dialog because money goes back and tickets
 * stop working. `resume`: an earlier refund never reached the provider; this sends that one.
 */
export function RefundOrderDialog(
  props: At & {
    orderId: string;
    buyerName: string;
    amount: string;
    tickets: number;
    resume: boolean;
  },
) {
  const [state, action] = useActionState(refundOrderAction, initialFormState);
  const verb = props.resume ? 'Send refund again' : 'Refund';
  return (
    <Dialog
      trigger={{
        label: (
          <>
            {verb}
            <span className="visually-hidden"> {props.buyerName}’s order</span>
          </>
        ),
        variant: 'danger-secondary',
        size: 'sm',
      }}
      title={`Refund ${props.buyerName}’s order?`}
      description={`${props.amount} goes back to the buyer: everything they paid. ${
        props.tickets === 1 ? 'The ticket stops' : `All ${props.tickets} tickets stop`
      } working at the door right away, even if already forwarded. When the payment provider confirms, the buyer gets an email and the seats go back on sale.`}
    >
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <Hidden {...props} />
        <input type="hidden" name="orderId" value={props.orderId} />
        <div className="cluster">
          <SubmitButton variant="danger" pendingLabel="Refunding…">
            Refund {props.amount}
          </SubmitButton>
          <DialogCancel>Keep order</DialogCancel>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Records a repayment the organizer made themselves (ADR-0092). Confirmed in a dialog because the
 * tickets stop working and the seats may be sold again, so it cannot be undone.
 */
export function MarkRepaidDialog(
  props: At & { orderId: string; buyerName: string; amount: string; tickets: number },
) {
  const [state, action] = useActionState(markRepaidAction, initialFormState);
  return (
    <Dialog
      trigger={{
        label: (
          <>
            Mark as repaid<span className="visually-hidden"> for {props.buyerName}’s order</span>
          </>
        ),
        variant: 'secondary',
        size: 'sm',
      }}
      title={`Did you repay ${props.buyerName}?`}
      description={`Do this only after you sent ${props.amount} back to the buyer. EventHub sends no money. ${
        props.tickets === 1 ? 'The ticket stops' : `All ${props.tickets} tickets stop`
      } working, the seats go back on sale, and the buyer gets an email that you repaid them. You cannot undo this.`}
    >
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <Hidden {...props} />
        <input type="hidden" name="orderId" value={props.orderId} />
        <TextArea
          name="note"
          id={`repaid-${props.orderId}`}
          label="How you repaid them"
          hint="For your team, for example “Bank transfer, 24 December”. Leave out account numbers."
          state={state}
          required
          maxLength={500}
          rows={3}
        />
        <div className="cluster">
          <SubmitButton variant="danger" pendingLabel="Saving…">
            Mark {props.amount} as repaid
          </SubmitButton>
          <DialogCancel>Not yet</DialogCancel>
        </div>
      </form>
    </Dialog>
  );
}
