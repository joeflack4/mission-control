#!/usr/bin/env bash
# Build and deploy to Cloud Run. GitHub Actions runs this; it also works from a computer
# signed in to gcloud. Needs PROJECT_ID, REGION, RUNTIME_SA and BUILDER_SA. WEB_TZ is the
# time zone for days and times, like America/New_York.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT
"$here/context.sh" "$context"
# The app has its own sign-in, so Google's check of the caller is off.
gcloud run deploy mission-control-web --source "$context" --quiet \
  --project "${PROJECT_ID:?}" --region "${REGION:?}" \
  --build-service-account "projects/$PROJECT_ID/serviceAccounts/${BUILDER_SA:?}" --service-account "${RUNTIME_SA:?}" \
  --no-invoker-iam-check --min-instances 0 --max-instances 1 --concurrency 40 --cpu 1 --memory 512Mi \
  --set-env-vars "TZ=${WEB_TZ:-UTC}" \
  --set-secrets "DATABASE_URL=mission-control-web-database-url:latest,WEB_PASSWORD_HASH=mission-control-web-password-hash:latest,SESSION_SECRET=mission-control-web-session-secret:latest"
