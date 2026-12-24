#!/usr/bin/env bash
# Step 5: store the signing secret of the email provider's webhook (ADR-0043), so that bounces and
# complaints reach EventHub. Create the webhook first: it needs the API's address from step 4 (see
# docs/operations/staging-deploy.md). Run it again to replace the secret.
#
#   scripts/staging/05-email-webhook.sh
source "$(dirname "$0")/lib.sh"

say "The webhook's signing secret from the email provider (typing is hidden):"
IFS= read -rs webhook_secret || true
[[ -n "$webhook_secret" ]] || die "no signing secret entered"
# The API refuses to start with a malformed one, so it is checked before it is stored.
[[ "$webhook_secret" =~ ^whsec_[A-Za-z0-9+/]{22,}={0,2}$ ]] || die "that is not a signing secret: it starts with whsec_"
printf '%s' "$webhook_secret" | put_secret resend-webhook-secret
unset webhook_secret
allow_secret resend-webhook-secret api

say "DONE. Run 04-services.sh again with the same three values: the API reads the secret when it is deployed."
