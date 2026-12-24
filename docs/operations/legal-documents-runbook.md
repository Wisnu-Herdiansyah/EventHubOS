# Terms of Service and Privacy Policy runbook (ADR-0075)

Who may run this: operators with the migrator database credentials. EventHub stores each
document's version and address, never its text: host the documents yourself, at a stable https
address per version, before publishing them here.

## Before external sign-up

Staging and production refuse to create organizations until **both** a Terms of Service and a
Privacy Policy version are published. Publish the first versions once the product owner (with
legal review) has supplied them.

## Publish a version

With `EVENTHUB_ENV` and `DATABASE_MIGRATOR_URL` set (on staging, use `scripts/staging/operator.sh` instead; `staging-deploy.md`, step 7):

```bash
pnpm legal:publish terms 2027-01-15 https://legal.your-domain.example/terms/2027-01-15 --by "Your Name"
```

```bash
pnpm legal:publish privacy 2027-01-15 https://legal.your-domain.example/privacy/2027-01-15 --by "Your Name"
```

- A version is 1–40 letters, digits, dots, dashes or underscores, starting with a letter or
  digit. A version already published is refused: publish a new one instead.
- The address must be https. Keep every published version reachable; acceptances point to it.
- It takes effect at once. Every active Owner who has not accepted it sees an "Updated terms"
  screen on the next page they open, and must accept before continuing. Admins and other roles
  are not asked. Organizations created from then on accept the new version.
- Published versions and acceptances cannot be changed or deleted (append-only).

## Check what was published and accepted

```sql
SELECT kind, version, url, published_at, published_by
  FROM eventhub.legal_document ORDER BY published_at DESC;

SELECT a.accepted_at, u.email, d.kind, d.version, a.context, a.organization_id
  FROM eventhub.legal_acceptance a
  JOIN eventhub.app_user u ON u.id = a.user_id
  JOIN eventhub.legal_document d ON d.id = a.document_id
 ORDER BY a.accepted_at DESC LIMIT 50;
```

Each publication is also in the audit log as `platform.legal_document_published`, and each
re-acceptance as `identity.legal_accepted`.
