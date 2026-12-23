'use client';

import { EVENT_THEMES, type EventTheme } from '@eventhub/kernel';
import { useActionState } from 'react';
import {
  createEventAction,
  duplicateEventAction,
  transitionEventAction,
  updateEventSettingsAction,
} from '@/app/actions/events';
import {
  createOrganizationAction,
  updateBillingContactAction,
  updateOrganizationProfileAction,
  updatePublicHandleAction,
  updateRetentionAction,
  updateTwoStepRequirementAction,
} from '@/app/actions/orgs';
import { initialFormState, type FormState } from '@/lib/errors';
import { VENUE_MODES, VISIBILITY } from '@/lib/options';
import { Field, FormMessage, Select, SubmitButton } from './form';
import { Dialog, DialogCancel } from './ui/dialog';
import { Icon } from './ui/icons';
import { LegalAcceptanceField } from './legal-forms';
import type { components } from '@/lib/api-types';

export function CreateOrganizationForm({
  idempotencyKey,
  timeZones,
  locales,
  legalDocuments = [],
}: {
  idempotencyKey: string;
  timeZones: string[];
  locales: string[];
  /** EventHub's current Terms and Privacy Policy, to accept (ADR-0075); empty until published. */
  legalDocuments?: components['schemas']['LegalDocument'][];
}) {
  const [state, action] = useActionState(createOrganizationAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <Field name="displayName" label="Organization name" state={state} maxLength={200} required />
      <div className="form__row">
        <Field
          name="locale"
          label="Language"
          state={state}
          defaultValue="en"
          list="locales"
          required
          hint="A language tag such as en or id-ID."
        />
        <Select
          name="timezone"
          label="Time zone"
          state={state}
          options={timeZones.map((z) => ({ value: z, label: z }))}
          defaultValue="UTC"
        />
      </div>
      <datalist id="locales">
        {locales.map((l) => (
          <option key={l} value={l} />
        ))}
      </datalist>
      <LegalAcceptanceField documents={legalDocuments} state={state} />
      <SubmitButton pendingLabel="Creating…">Create organization</SubmitButton>
    </form>
  );
}

export function CreateEventForm({
  organizationId,
  idempotencyKey,
  timeZones,
  defaultTimeZone,
}: {
  organizationId: string;
  idempotencyKey: string;
  timeZones: string[];
  defaultTimeZone: string;
}) {
  const [state, action] = useActionState(createEventAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <input type="hidden" name="organizationId" value={organizationId} />
      <Field name="name" label="Event name" state={state} maxLength={200} required />
      <Field
        name="slug"
        label="URL slug"
        state={state}
        maxLength={64}
        required
        hint="Lowercase letters, digits and hyphens, e.g. jakarta-summit-2027."
      />
      <div className="form__row">
        <Select
          name="timezone"
          label="Event time zone"
          state={state}
          options={timeZones.map((z) => ({ value: z, label: z }))}
          defaultValue={defaultTimeZone}
        />
        <Select
          name="venueMode"
          label="Format"
          state={state}
          options={VENUE_MODES}
          defaultValue="in_person"
        />
      </div>
      <div className="form__row">
        <Field
          name="startsAt"
          label="Starts"
          type="datetime-local"
          state={state}
          required
          hint="In the event time zone."
        />
        <Field
          name="endsAt"
          label="Ends"
          type="datetime-local"
          state={state}
          required
          hint="In the event time zone."
        />
      </div>
      <Field
        name="primaryLanguage"
        label="Primary language"
        state={state}
        defaultValue="en"
        required
      />
      <SubmitButton pendingLabel="Creating…">Create event</SubmitButton>
    </form>
  );
}

/** Copy this event into a new draft (ADR-0036), in a dialog on the event page. */
export function DuplicateEventForm(props: {
  organizationId: string;
  eventId: string;
  timeZone: string;
  idempotencyKey: string;
  defaults: { name: string; slug: string; startsAt: string };
}) {
  const [state, action] = useActionState(duplicateEventAction, initialFormState);
  return (
    <Dialog
      trigger={{ label: 'Duplicate…', variant: 'secondary', icon: 'copy' }}
      title="Duplicate this event"
      description="Creates a new draft with this event’s details, settings and draft page. Attendees are not copied, and nothing is published."
    >
      <form action={action} className="form" noValidate>
        <FormMessage state={state} />
        <input type="hidden" name="organizationId" value={props.organizationId} />
        <input type="hidden" name="eventId" value={props.eventId} />
        <input type="hidden" name="timezone" value={props.timeZone} />
        <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
        <Field
          name="name"
          label="New event name"
          state={state}
          maxLength={200}
          required
          defaultValue={props.defaults.name}
        />
        <Field
          name="slug"
          label="URL slug"
          state={state}
          maxLength={64}
          required
          defaultValue={props.defaults.slug}
          hint="Lowercase letters, digits and hyphens. It must differ from other events’."
        />
        <Field
          name="startsAt"
          label="Starts"
          type="datetime-local"
          state={state}
          required
          defaultValue={props.defaults.startsAt}
          hint={`In ${props.timeZone}. It lasts as long as this one, and the registration window moves with it.`}
        />
        <div className="form__actions form__actions--end">
          <DialogCancel>Cancel</DialogCancel>
          <SubmitButton pendingLabel="Duplicating…">Create draft copy</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

/** Page colour presets (ADR-0046), from the shared list the API validates against. */
const THEME_LABELS: Record<EventTheme, string> = {
  default: 'Blue (standard)',
  'navy-gold': 'Navy and gold',
  forest: 'Forest',
  ember: 'Ember',
};
const THEMES = EVENT_THEMES.map((value) => ({ value, label: THEME_LABELS[value] }));

export interface SettingsDefaults {
  visibility: string;
  /** Page colour preset (ADR-0046). */
  theme: string;
  title: string;
  description: string;
  /** Library image for link previews, or empty (ADR-0046). */
  sharingImage: string;
  privacyPolicyUrl: string;
  termsUrl: string;
  email: string;
  contactUrl: string;
  opensAt: string;
  closesAt: string;
  capacity: string;
  waitlist: boolean;
  waitlistLimit: string;
  /** Each sign-up waits for approval (ADR-0064). */
  approval: boolean;
  /** Reminder email the day before (ADR-0062). */
  reminder: boolean;
  /** Ask for feedback after the event (ADR-0063). */
  feedback: boolean;
}

/** Reminder email on or off (ADR-0062). On unless the organizer switches it off. */
function ReminderField({ state, defaultChecked }: { state: FormState; defaultChecked: boolean }) {
  const values = state.values;
  // After a failed save, show what was submitted rather than the stored value.
  const checked = values ? values.reminder === 'on' : defaultChecked;
  return (
    <div className="field">
      <label className="checkbox">
        <input
          type="checkbox"
          name="reminder"
          defaultChecked={checked}
          aria-describedby="reminder-hint"
        />
        <span>Email a reminder the day before</span>
      </label>
      <span className="field__hint" id="reminder-hint">
        Everyone with a confirmed seat gets one email in the 24 hours before the event starts, with
        the time and a link to the event page. People who sign up in those last 24 hours get only
        their confirmation.
      </span>
    </div>
  );
}

/** Approval on or off (ADR-0064), with its field error from the form state. */
function ApprovalField({ state, defaultChecked }: { state: FormState; defaultChecked: boolean }) {
  const error = state.fields?.approval;
  const values = state.values;
  // After a failed save, show what was submitted rather than the stored value.
  const checked = values ? values.approval === 'on' : defaultChecked;
  return (
    <div className="field">
      <label className="checkbox">
        <input
          type="checkbox"
          name="approval"
          defaultChecked={checked}
          aria-describedby={error ? 'approval-error approval-hint' : 'approval-hint'}
          aria-invalid={error ? true : undefined}
        />
        <span>Approve each sign-up before confirming it</span>
      </label>
      <span className="field__hint" id="approval-hint">
        Sign-ups wait as requests under Registrations until you approve or decline them. Requests
        hold no seat; people get their ticket only once approved. Can’t be combined with a waitlist.
      </span>
      {error ? (
        <div className="field__error" id="approval-error">
          <Icon name="error" size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Feedback request on or off (ADR-0063). Off unless the organizer switches it on. */
function FeedbackField({ state, defaultChecked }: { state: FormState; defaultChecked: boolean }) {
  const values = state.values;
  // After a failed save, show what was submitted rather than the stored value.
  const checked = values ? values.feedback === 'on' : defaultChecked;
  return (
    <div className="field">
      <label className="checkbox">
        <input
          type="checkbox"
          name="feedback"
          defaultChecked={checked}
          aria-describedby="feedback-hint"
        />
        <span>Ask for feedback after the event</span>
      </label>
      <span className="field__hint" id="feedback-hint">
        When the event ends, people who checked in get one email asking for a rating from 1 to 5 and
        an optional comment. If nobody was checked in, everyone with a confirmed seat is asked. You
        see the answers in the report, without names.
      </span>
    </div>
  );
}

/** Waitlist on or off (ADR-0035), with its field error from the form state. */
function WaitlistField({ state, defaultChecked }: { state: FormState; defaultChecked: boolean }) {
  const error = state.fields?.waitlist;
  const values = state.values;
  // After a failed save, show what was submitted rather than the stored value.
  const checked = values ? values.waitlist === 'on' : defaultChecked;
  return (
    <div className="field">
      <label className="checkbox">
        <input
          type="checkbox"
          name="waitlist"
          defaultChecked={checked}
          aria-describedby={error ? 'waitlist-error waitlist-hint' : 'waitlist-hint'}
          aria-invalid={error ? true : undefined}
        />
        <span>Take a waitlist when the event is full</span>
      </label>
      <span className="field__hint" id="waitlist-hint">
        Needs a capacity. When someone cancels or you raise the capacity, the next person waiting
        gets the seat and an email with their ticket.
      </span>
      {error ? (
        <div className="field__error" id="waitlist-error">
          <Icon name="error" size={16} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}

export function EventSettingsForm(props: {
  organizationId: string;
  eventId: string;
  version: number;
  timeZone: string;
  idempotencyKey: string;
  defaults: SettingsDefaults;
  /** The organization's image library, for the sharing image (ADR-0046). */
  images?: Array<{ id: string; name: string }>;
}) {
  const [state, action] = useActionState(updateEventSettingsAction, initialFormState);
  const d = props.defaults;
  const images = props.images ?? [];
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="eventId" value={props.eventId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="timezone" value={props.timeZone} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <Select
        name="visibility"
        label="Visibility"
        state={state}
        options={VISIBILITY}
        defaultValue={d.visibility}
      />
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Look</legend>
        <Select
          name="theme"
          label="Page colours"
          state={state}
          options={THEMES.map((t) => ({ value: t.value, label: t.label }))}
          defaultValue={d.theme}
          hint="Colour sets checked for readable contrast. They apply to the public page and the editor preview."
        />
        <ul className="theme-swatches" aria-label="Page colour sets">
          {THEMES.map((t) => (
            <li key={t.value} className="theme-swatch">
              <span
                className={`theme-swatch__chip theme-swatch__chip--${t.value}`}
                aria-hidden="true"
              />
              {t.label}
            </li>
          ))}
        </ul>
      </fieldset>
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Sharing</legend>
        <Field
          name="title"
          label="Sharing title"
          state={state}
          defaultValue={d.title}
          maxLength={70}
          hint="Up to 70 characters, shown in search results and link previews."
        />
        <Field
          name="description"
          label="Sharing description"
          state={state}
          defaultValue={d.description}
          maxLength={200}
          hint="Up to 200 characters."
        />
        <Select
          name="sharingImage"
          label="Sharing image"
          state={state}
          options={[
            { value: '', label: 'No image' },
            ...(d.sharingImage && !images.some((i) => i.id === d.sharingImage)
              ? [{ value: d.sharingImage, label: 'Current image' }]
              : []),
            ...images.map((i) => ({ value: i.id, label: i.name })),
          ]}
          defaultValue={d.sharingImage}
          hint={
            images.length === 0
              ? 'Your image library is empty. Upload images on the Images page.'
              : 'Shown in link previews (chat apps, social networks). Wide images work best, about 1200 × 630.'
          }
        />
      </fieldset>
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Legal</legend>
        <Field
          name="privacyPolicyUrl"
          label="Privacy policy URL"
          type="url"
          state={state}
          defaultValue={d.privacyPolicyUrl}
          placeholder="https://"
          hint="Required before scheduling. Must start with https://."
        />
        <Field
          name="termsUrl"
          label="Terms URL"
          type="url"
          state={state}
          defaultValue={d.termsUrl}
          placeholder="https://"
        />
      </fieldset>
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Contact</legend>
        <div className="form__row">
          <Field
            name="email"
            label="Contact email"
            type="email"
            state={state}
            defaultValue={d.email}
          />
          <Field
            name="contactUrl"
            label="Contact page URL"
            type="url"
            state={state}
            defaultValue={d.contactUrl}
            placeholder="https://"
          />
        </div>
      </fieldset>
      <fieldset className="fieldset">
        <legend className="fieldset__legend">Registration</legend>
        <div className="form__row">
          <Field
            name="opensAt"
            label="Opens"
            type="datetime-local"
            state={state}
            defaultValue={d.opensAt}
            hint={`In ${props.timeZone}.`}
          />
          <Field
            name="closesAt"
            label="Closes"
            type="datetime-local"
            state={state}
            defaultValue={d.closesAt}
            hint={`In ${props.timeZone}.`}
          />
          <Field
            name="capacity"
            label="Capacity"
            type="number"
            min={1}
            state={state}
            defaultValue={d.capacity}
          />
        </div>
        <WaitlistField state={state} defaultChecked={d.waitlist} />
        <div className="form__row">
          <Field
            name="waitlistLimit"
            label="Waitlist limit"
            type="number"
            min={1}
            state={state}
            defaultValue={d.waitlistLimit}
            hint="Optional. Once this many people are waiting, the event shows as full. When registration closes, everyone still waiting is emailed that no seat became free."
          />
        </div>
        <ApprovalField state={state} defaultChecked={d.approval} />
        <ReminderField state={state} defaultChecked={d.reminder} />
        <FeedbackField state={state} defaultChecked={d.feedback} />
      </fieldset>
      <div className="form__actions">
        <SubmitButton pendingLabel="Saving…">Save settings</SubmitButton>
      </div>
    </form>
  );
}

export interface TransitionProps {
  organizationId: string;
  eventId: string;
  version: number;
  to: string;
  label: string;
  idempotencyKey: string;
  /** Incomplete recommended items that must be acknowledged (scheduling only). */
  warnings?: Array<{ id: string; message: string }>;
  tone?: 'primary' | 'secondary' | 'danger';
  /** What the transition does, shown beside the button. */
  description?: string;
}

export function TransitionForm(props: TransitionProps) {
  const [state, action] = useActionState(transitionEventAction, initialFormState);
  return (
    <form action={action} className="form">
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="eventId" value={props.eventId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="to" value={props.to} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      {props.warnings && props.warnings.length > 0 ? (
        <fieldset className="fieldset">
          <legend className="fieldset__legend">Recommended items you are skipping</legend>
          {props.warnings.map((w) => (
            <label key={w.id} className="checkbox">
              <input type="checkbox" name="acknowledgedWarnings" value={w.id} required />
              <span>{w.message}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="form__actions">
        <SubmitButton
          variant={props.tone === 'danger' ? 'danger-secondary' : props.tone}
          pendingLabel="Updating…"
        >
          {props.label}
        </SubmitButton>
        {props.description ? <span className="field__hint">{props.description}</span> : null}
      </div>
    </form>
  );
}

export function OrganizationProfileForm(props: {
  organizationId: string;
  version: number;
  idempotencyKey: string;
  timeZones: string[];
  locales: string[];
  defaults: { displayName: string; legalName: string; locale: string; timezone: string };
}) {
  const [state, action] = useActionState(updateOrganizationProfileAction, initialFormState);
  const d = props.defaults;
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <Field
        name="displayName"
        label="Organization name"
        state={state}
        defaultValue={d.displayName}
        maxLength={200}
        required
      />
      <Field
        name="legalName"
        label="Legal name"
        state={state}
        defaultValue={d.legalName}
        maxLength={300}
        hint="The registered company name, if different. Leave empty to remove."
      />
      <div className="form__row">
        <Field
          name="locale"
          label="Language"
          state={state}
          defaultValue={d.locale}
          list="settings-locales"
          required
          hint="A language tag such as en or id-ID."
        />
        <Select
          name="timezone"
          label="Time zone"
          state={state}
          options={props.timeZones.map((z) => ({ value: z, label: z }))}
          defaultValue={d.timezone}
          hint="Default for new events. Existing events keep their own time zone."
        />
      </div>
      <datalist id="settings-locales">
        {props.locales.map((l) => (
          <option key={l} value={l} />
        ))}
      </datalist>
      <SubmitButton pendingLabel="Saving…">Save profile</SubmitButton>
    </form>
  );
}

export function BillingContactForm(props: {
  organizationId: string;
  version: number;
  idempotencyKey: string;
  defaults: { name: string; email: string };
}) {
  const [state, action] = useActionState(updateBillingContactAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <Field
        name="billingName"
        label="Billing contact name"
        state={state}
        defaultValue={props.defaults.name}
        maxLength={200}
        autoComplete="off"
      />
      <Field
        name="billingEmail"
        label="Billing contact email"
        type="email"
        state={state}
        defaultValue={props.defaults.email}
        maxLength={254}
        autoComplete="off"
        hint="Receives invoices and payment notices. Clear both fields to remove the contact."
      />
      <SubmitButton pendingLabel="Saving…">Save billing contact</SubmitButton>
    </form>
  );
}

export function PublicHandleForm(props: {
  organizationId: string;
  version: number;
  idempotencyKey: string;
  handle: string;
  example: string;
}) {
  const [state, action] = useActionState(updatePublicHandleAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <Field
        name="publicHandle"
        label="Public handle"
        state={state}
        defaultValue={props.handle}
        maxLength={40}
        autoComplete="off"
        hint={`3–40 lowercase letters, digits and hyphens. Event pages live at ${props.example}. Changing it breaks links already shared.`}
      />
      <div className="form__actions">
        <SubmitButton pendingLabel="Saving…">Save public address</SubmitButton>
      </div>
    </form>
  );
}

/** ADR-0074: how long attendee personal data is kept after each event ends. */
export function RetentionForm(props: {
  organizationId: string;
  version: number;
  idempotencyKey: string;
  months: number;
}) {
  const [state, action] = useActionState(updateRetentionAction, initialFormState);
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <Select
        name="attendeeRetentionMonths"
        label="Keep attendee details for"
        state={state}
        options={[3, 6, 12, 24].map((m) => ({
          value: String(m),
          label: `${m} months after the event`,
        }))}
        defaultValue={String(props.months)}
        hint="Afterwards, names, email addresses, answers, staff notes and feedback comments are deleted for good. Counts, check-ins and ratings stay in your reports. A change applies to past events too."
      />
      <div className="form__actions">
        <SubmitButton pendingLabel="Saving…">Save retention</SubmitButton>
      </div>
    </form>
  );
}

/** ADR-0024: require two-step verification for Owners, Admins and Billing admins. */
export function TwoStepRequirementForm(props: {
  organizationId: string;
  version: number;
  idempotencyKey: string;
  required: boolean;
}) {
  const [state, action] = useActionState(updateTwoStepRequirementAction, initialFormState);
  const error = state.fields?.requireMfaForAdmins;
  const hintId = 'require-mfa-hint';
  const errorId = 'require-mfa-error';
  return (
    <form action={action} className="form" noValidate>
      <FormMessage state={state} />
      <input type="hidden" name="organizationId" value={props.organizationId} />
      <input type="hidden" name="expectedVersion" value={props.version} />
      <input type="hidden" name="idempotencyKey" value={props.idempotencyKey} />
      <div className="field">
        <label className="checkbox">
          <input
            type="checkbox"
            name="requireMfaForAdmins"
            defaultChecked={props.required}
            aria-describedby={error ? `${errorId} ${hintId}` : hintId}
            aria-invalid={error ? true : undefined}
          />
          <span>Require two-step verification for Owners, Admins and Billing admins</span>
        </label>
        <span className="field__hint" id={hintId}>
          Anyone in these roles without it can’t open this organization’s events, team or settings
          until they set it up. Other roles are not affected.
        </span>
        {error ? (
          <div className="field__error" id={errorId}>
            <Icon name="error" size={16} />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
      <div className="form__actions">
        <SubmitButton pendingLabel="Saving…">Save security settings</SubmitButton>
      </div>
    </form>
  );
}
