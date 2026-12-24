# ADR-0096: Database setup without a superuser, and a complete staging deployment

- Status: accepted; built. Not yet run against Google Cloud
- Date: 2026-12-24
- Builds on: ADR-0003 (tenant isolation), ADR-0056 (Cloud SQL), ADR-0059 (staging scripts)
- Threat model: T2

## Context

The bootstrap gave the migrator role `BYPASSRLS` and named attributes such as `NOSUPERUSER`.
PostgreSQL allows that only to an administrator who holds those attributes. Google documents
`CREATEROLE`, `CREATEDB` and `LOGIN` for Cloud SQL's `postgres` user, and no superuser. On a local
PostgreSQL 16 limited to those rights, the bootstrap stopped at its first statement, so staging could
not have been set up. Tests missed it because they ran as a superuser.

The staging scripts also predated several features: no way to publish the legal documents or grant
platform staff, no email webhook, and the API deployed before the worker.

## Decision

- **No role bypasses row-level security.** The migrator reaches every row through a policy of its own,
  `migrator_all` (migration 0055). It owns the tables and runs the reviewed `SECURITY DEFINER`
  functions, so its reach is unchanged. The runtime roles are not members of it.
- **A table added later needs the same policy.** A test checks every table with row-level security;
  without the policy those functions would silently find no rows.
- **The bootstrap checks instead of naming.** It creates plain roles, then refuses and undoes
  everything if one holds a powerful attribute, may use `public`, or may create objects in the database.
- **Passwords are sent as SCRAM verifiers**, because hiding a statement from the server's log also
  needs a superuser.
- **The integration suite always bootstraps with Cloud SQL's documented rights**, so CI keeps this true.
- **Scripts:** the worker is deployed before the API; `05-email-webhook.sh` stores the webhook's
  secret; `operator.sh` runs the legal and staff commands as a Cloud Run job, because only Cloud Run
  reaches the database.

## Limits

- The rights are Google's documented ones, reproduced locally. The real instance may differ.
- A database set up before this needs a superuser once, to remove `BYPASSRLS`, and must apply
  migration 0055 before the new bootstrap runs. None is deployed.
- Cloud Run's history keeps the operator commands' arguments, including a staff member's email address.
