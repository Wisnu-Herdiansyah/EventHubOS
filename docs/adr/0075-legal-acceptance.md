# ADR-0075: Record which Terms and Privacy Policy versions were accepted

- Status: accepted; built (documents to be supplied by the product owner)
- Date: 2026-11-26
- Closes: D10 (legal acceptance artefacts for ORG-01)

## Context

Creating an organization (ORG-01) should capture agreement to EventHub's Terms of Service and
Privacy Policy. Today only a verified email is required. GR 33/2026 restricts consent that is
bundled with acceptance of general terms
([Chambers](https://chambers.com/practice-guides/guides/data-protection-privacy-2026/indonesia/law-and-practice)),
so accepting terms and consenting to processing are kept apart. Decided with the product owner
on 2026-11-26.

## Decision

- When someone creates an organization, they **tick to accept the current Terms of Service
  and Privacy Policy**. The tick is not pre-ticked.
- EventHub records **which version** of each document, **who** accepted it, **when**, and
  **for which organization**. Records are append-only.
- **A new version asks again.** The next time an Owner signs in after a version change, they
  accept the new version before continuing.
- **The product owner supplies the documents.** EventHub stores each version's identifier,
  publication date and address, and makes no claim about the content. Until real documents
  exist, sign-up stays closed to the public (D10 "before external sign-up").
- Attendees registering for an event accept the **organizer's** privacy notice, already
  required per event (`legal.privacyPolicyUrl`). This ADR is about organizers' acceptance of
  EventHub's own terms.

## Built

- **Migration `0039`.** `legal_document` (kind, version, https address, publication time and
  operator; one row per kind and version) and `legal_acceptance` (who, which document version,
  when, and the organization created with it, if any). Both are append-only (`reject_mutation`)
  with RLS forced and no policies or grants: the runtime roles reach them only through three
  SECURITY DEFINER functions: the current documents, what a person still has to accept, and
  recording an acceptance. EventHub stores addresses and versions, never the documents' text.
- **Publishing is an operator step.** `pnpm legal:publish terms|privacy <version> <https> --by
"<name>"` needs the migrator credentials, refuses a version already published or an address
  that is not https, and writes a platform audit entry. There is no API to publish
  ([runbook](../operations/legal-documents-runbook.md)).
- **Creating an organization.** Once both documents are published, `POST /v1/organizations`
  needs `acceptLegal: {termsVersion, privacyVersion}`, the versions the person was shown. A
  missing tick is a field error on `acceptLegal`; a version that is no longer current is refused
  with `legal_versions_changed` and nothing is created. The acceptance is recorded in the same
  transaction as the organization, and the creation audit entry carries the versions.
- **Staging and production refuse to create organizations until both documents are published**
  (`legal_documents_unpublished`), so external sign-up cannot run without them. Local runs and
  tests work without documents.
- **A new version asks again.** `GET /v1/me` lists `legalPending`: current versions the person has
  not accepted, for **active Owners of an active organization** only (Admins and other roles are
  not asked; Owners hold the relationship with EventHub). While it is not empty, the admin shows
  an "Updated terms" screen in place of every signed-in page, with the documents linked and an
  unticked box; `POST /v1/me/legal-acceptance` (idempotent) records it and writes an
  `identity.legal_accepted` audit entry. Accepting a version already accepted adds nothing.
- **The API enforces it too.** While someone has a version to accept, every organization route
  answers `403 legal_acceptance_required`, in every organization they belong to, not only where
  they are Owner. The check sits in `withOrganization`, next to the two-step verification check.
  What is needed to accept stays open: `/v1/me`, `/v1/me/organizations`, `/v1/legal/documents`,
  `/v1/me/legal-acceptance`, and sign-in and account routes. So a script or an old browser tab
  cannot carry on past the new terms. Tested, including by mutation.
- **Admin.** The create-organization form shows the tick box, never pre-ticked, with both
  documents linked (opening in a new tab, so the form keeps its input). Hidden fields carry the
  versions shown.
- **Tests.** API and database (`tests/e2e/legal-acceptance.int.test.ts`: unpublished, remote
  refusal, recorded versions and audit, Owners asked and Admins not, pre-existing Owners, stale
  versions, validation, runtime roles refused, append-only) and a browser test
  (`legal-acceptance.platform.spec.ts`) in a separate Playwright project that runs after all
  other browser tests, because published documents apply to every organizer. 13 of 13 mutations
  of the API and SQL checks were caught.

## Still open

- The real documents and their addresses (product owner, with the lawyer review in D9/D10).
- Attendees' consent is unchanged: the organizer's privacy notice per event.
