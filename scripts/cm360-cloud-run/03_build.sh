#!/usr/bin/env bash
# Build the cm360-mcp image with Cloud Build and push it to Artifact Registry,
# tagged with the current git commit. Prints the digest to deploy.
#
# Builds what is committed: refuses to run with uncommitted changes, so the
# tag matches the code in the image. ALLOW_DIRTY=1 overrides (tag gets "-dirty").
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "${SCRIPT_DIR}/env.sh"
cd "${SCRIPT_DIR}/../.."

TAG="$(git rev-parse --short HEAD)"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  if [[ -z "${ALLOW_DIRTY:-}" ]]; then
    echo "Uncommitted changes; commit first or set ALLOW_DIRTY=1." >&2
    exit 1
  fi
  TAG="${TAG}-dirty"
fi

echo "Project: ${PROJECT_ID}  Image: ${IMAGE}:${TAG}  Account: $(gcloud config get-value account 2>/dev/null)"
"${GCLOUD[@]}" builds submit --region="${REGION}" \
  --config="${SCRIPT_DIR}/cloudbuild.yaml" \
  --substitutions="_IMAGE=${IMAGE}:${TAG}" \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${BUILD_SA_EMAIL}" \
  --default-buckets-behavior=REGIONAL_USER_OWNED_BUCKET .

DIGEST="$("${GCLOUD[@]}" artifacts docker images describe "${IMAGE}:${TAG}" \
  --format="value(image_summary.digest)")"
echo "Built ${IMAGE}@${DIGEST}"
echo "Next: ./scripts/cm360-cloud-run/04_deploy.sh ${IMAGE}@${DIGEST}"
