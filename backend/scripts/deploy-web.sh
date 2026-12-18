#!/usr/bin/env bash
# Builds the frontend against the deployed stack and publishes it to Amplify Hosting.
#   npm run deploy:web            (from backend/)
set -euo pipefail
cd "$(dirname "$0")/.."
STACK=${STACK_NAME:-shishirsetu}
out() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
APP_ID=$(out WebAppId); URL=$(out WebUrl)

cat > ../frontend/.env.production.local <<ENV
VITE_API_URL=$(out ApiUrl)
VITE_REGION=$(out Region)
VITE_USER_POOL_ID=$(out UserPoolId)
VITE_USER_POOL_CLIENT_ID=$(out UserPoolClientId)
VITE_EVENTS_HTTP=$(out EventsHttp)
VITE_EVENTS_REALTIME=$(out EventsRealtime)
ENV

(cd ../frontend && npm run build >/dev/null && echo "built frontend")
ZIP=$(mktemp -d)/web.zip
python3 -c "import shutil,sys; shutil.make_archive(sys.argv[1][:-4], 'zip', sys.argv[2])" "$ZIP" ../frontend/dist

read -r JOB UPLOAD < <(aws amplify create-deployment --app-id "$APP_ID" --branch-name main --query '[jobId,zipUploadUrl]' --output text)
curl -sf -X PUT -H 'Content-Type: application/zip' --data-binary @"$ZIP" "$UPLOAD" >/dev/null && echo "uploaded"
aws amplify start-deployment --app-id "$APP_ID" --branch-name main --job-id "$JOB" >/dev/null
for _ in $(seq 1 60); do
  S=$(aws amplify get-job --app-id "$APP_ID" --branch-name main --job-id "$JOB" --query 'job.summary.status' --output text)
  case $S in SUCCEED) echo "live at $URL"; exit 0;; FAILED|CANCELLED) echo "deploy $S"; exit 1;; esac
  sleep 3
done
echo "still deploying; check the Amplify console"; exit 1
