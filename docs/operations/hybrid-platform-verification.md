# Platform verification (ADR-0056)

A check before staging takes real use, run against the product owner's Google Cloud project
(`event-hub-2b58e`) and Vercel team. Nothing here may use production data. Record each result in
ADR-0056, and the regions and speed in ADR-0055.

Setup steps for the product owner are in `staging-setup.md`, and the deployment commands in
`staging-deploy.md`.

## Steps

1. **Roles and RLS.** Run the bootstrap and migration jobs from the `api` image. Expect all 57
   migrations to apply and the three roles to exist without `BYPASSRLS`. Cloud SQL's `postgres`
   user is not a full superuser. The jobs are tested with the rights Google documents for it
   (ADR-0096), so a permission error here means the real ones differ: report its text.
2. **Database connections (ADR-0057).** The API, worker and jobs connect through the Cloud SQL
   socket Cloud Run mounts, with the instance attached to each service. Confirm the instance has
   no public address open to the internet, and that a service without the instance attached
   cannot connect.
3. **Integration suite.** CI runs it on every change with the bootstrap limited to Cloud SQL's
   documented rights (ADR-0096). Its setup needs a superuser, which Cloud SQL does not offer, so it
   is not run against the instance; steps 1, 5 and 6 cover the real one.
4. **Images.** Run `pnpm test:live` with `GCS_CONTRACT_BUCKET` set to a private test bucket.
   Expect the contract and the "private and uncached" test to pass.
5. **API and worker on Cloud Run.** Deploy both with the scripts. Check `/health/ready`, and that
   the worker delivers a verification email. With the email webhook set, send to the provider's
   bounce test address and check that the address is recorded as bounced (ADR-0043).
6. **Admin and site on Vercel.** Deploy both pointing at the API. Publish the legal documents, then
   sign in, create an organization, publish an event, and open its public page on the wildcard
   domain. Register for it and check in with the emailed QR code. Grant yourself platform staff,
   turn on two-step verification, and open the Platform page. Confirm that ticket sales are
   unavailable: no payment gateway is set in staging (ADR-0090).
7. **Visitor addresses (ADR-0058).** With the shared key set on the API and both apps:
   - sign in wrongly from one browser until it is limited, and confirm another network can still
     sign in;
   - confirm the Vercel proxy hop settings (`ADMIN_TRUSTED_PROXY_HOPS`, `SITE_TRUSTED_PROXY_HOPS`)
     give the visitor's real address, not Vercel's;
   - call the API directly, without the apps, and record which address it is limited by. If that
     is Google's front end rather than the caller, record it in ADR-0058 as the next thing to fix.
8. **Regions and speed.** Record the Vercel Functions region chosen for the admin and site, and
   the API-to-database round trip (for example, the median `/health/ready` time over 20 calls).
   Copy them into ADR-0055.

If a step fails, stop and record why. Steps 1 to 3 decide whether Cloud SQL can hold the database
as designed.
