#!/usr/bin/env bash
# Manual deploy to AWS Lambda: test -> package -> backup current code -> update -> health check.
# Usage: npm run deploy   (or: yarn deploy)
# Env overrides: FUNCTION_NAME, AWS_REGION, HEALTH_URL, ALLOW_DIRTY=1 (deploy with uncommitted changes)
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

function_name="${FUNCTION_NAME:-be-platform}"
region="${AWS_REGION:-us-east-1}"
health_url="${HEALTH_URL:-https://yepswakp3nxo4qoeynn74xhnt40wqlia.lambda-url.us-east-1.on.aws/api/health}"
zip_file="dist/be-platform-lambda.zip"

step() { printf '\n==> %s\n' "$*"; }

step "Checking git working tree"
if [ -n "$(git status --porcelain)" ] && [ "${ALLOW_DIRTY:-0}" != "1" ]; then
  git status --short
  echo "Uncommitted changes would be deployed. Commit them first, or rerun with ALLOW_DIRTY=1." >&2
  exit 1
fi
echo "Deploying $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD)) to $function_name in $region"

step "Checking AWS session"
aws sts get-caller-identity --query Arn --output text >/dev/null \
  || { echo "AWS session invalid. Run 'aws login' and retry." >&2; exit 1; }

step "Running tests"
npm test

step "Building Lambda ZIP"
npm run --silent package:lambda

step "Backing up current Lambda code"
backup_file="dist/be-platform-lambda-backup-$(date +%Y%m%d-%H%M%S).zip"
curl -fsS -o "$backup_file" \
  "$(aws lambda get-function --function-name "$function_name" --region "$region" --query 'Code.Location' --output text)"
echo "Rollback ZIP: $backup_file"

step "Updating Lambda code"
aws lambda update-function-code --function-name "$function_name" --region "$region" \
  --zip-file "fileb://$zip_file" --query '{LastModified:LastModified,CodeSha256:CodeSha256}' --output text
aws lambda wait function-updated --function-name "$function_name" --region "$region"

step "Health check"
curl -fsS --max-time 60 --retry 3 --retry-delay 5 "$health_url"
printf '\n\nDeploy complete. To roll back:\n  aws lambda update-function-code --function-name %s --region %s --zip-file fileb://%s\n' \
  "$function_name" "$region" "$backup_file"
