#!/usr/bin/env bash
# Operator commands that need the database, which only Cloud Run can reach. Runs one as a Cloud Run
# job from the deployed api image. Needs step 3 done.
#
#   scripts/staging/operator.sh legal terms   2027-01-15 https://example.com/terms   --by "Your Name"
#   scripts/staging/operator.sh legal privacy 2027-01-15 https://example.com/privacy --by "Your Name"
#   scripts/staging/operator.sh staff grant  person@example.com --by "Your Name"
#   scripts/staging/operator.sh staff revoke person@example.com --by "Your Name"
#
# The arguments are not secret, but the project's Cloud Run history keeps them.
source "$(dirname "$0")/lib.sh"

case "${1:-}" in
  legal) cli=apps/api/src/cli/legal-publish.ts ;;
  staff) cli=apps/api/src/cli/platform-staff.ts ;;
  *) die "say what to run: legal or staff (examples at the top of this file)" ;;
esac
shift
[[ $# -gt 0 ]] || die "no arguments given (examples at the top of this file)"
for value in "$@"; do
  [[ "$value" != *'|'* ]] || die "an argument may not contain the character |"
done
# Values may contain commas and spaces, so gcloud is told to split on another character.
join() { local IFS='|'; echo "^|^$*"; }

# The job itself is stored without arguments: started by accident, it only prints its usage.
"${GCLOUD[@]}" run jobs deploy eventhub-operator --region="$REGION" --image="$(image api)" \
  --service-account="$(sa jobs)" --set-cloudsql-instances="$CONNECTION" \
  --max-retries=0 --task-timeout=120s \
  --command=node --args="$cli" \
  --set-env-vars="EVENTHUB_ENV=staging" \
  --set-secrets="DATABASE_MIGRATOR_URL=database-migrator-url:latest" >/dev/null
"${GCLOUD[@]}" run jobs execute eventhub-operator --region="$REGION" --wait \
  --args="$(join "$cli" "$@")" ||
  die "the command failed. Its message is in the Google Cloud console: Cloud Run, Jobs, eventhub-operator, Logs"
say "DONE."
