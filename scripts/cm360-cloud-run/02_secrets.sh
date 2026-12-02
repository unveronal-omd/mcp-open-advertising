#!/usr/bin/env bash
# Create the two Auth0 client-secret secrets and let the runtime service
# account read each one (and nothing else). Idempotent: a secret that already
# has a value is kept.
#
# Values come from a file or a hidden prompt, never from arguments:
#   CONNECT_SECRET_FILE=~/path/connect.txt VAULT_SECRET_FILE=~/path/vault.txt \
#     ./scripts/cm360-cloud-run/02_secrets.sh
# Without the file variable, the script prompts (Enter skips).
#
# Rotate one secret (adds a new version; redeploy to pin it):
#   ./scripts/cm360-cloud-run/02_secrets.sh --rotate <secret-name>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "${SCRIPT_DIR}/env.sh"

ROTATE=""
if [[ "${1:-}" == "--rotate" ]]; then
  ROTATE="${2:?usage: $0 --rotate <secret-name>}"
fi

has_version() {
  [[ -n "$("${GCLOUD[@]}" secrets versions list "$1" \
    --filter="state=ENABLED" --limit=1 --format="value(name)" 2>/dev/null)" ]]
}

# Prints the value from $2 (a file path) or a hidden prompt; empty to skip.
read_value() {
  local name="$1" file="$2" value=""
  if [[ -n "${file}" ]]; then
    value="$(tr -d '\r\n' <"${file/#\~/$HOME}")"
  else
    read -r -s -p "    Value for ${name} (Enter to skip): " value </dev/tty
    echo >&2
  fi
  printf '%s' "${value}"
}

for name in "${SECRETS[@]}"; do
  if [[ -n "${ROTATE}" && "${name}" != "${ROTATE}" ]]; then
    continue
  fi
  echo "==> ${name}"

  if ! "${GCLOUD[@]}" secrets describe "${name}" >/dev/null 2>&1; then
    "${GCLOUD[@]}" secrets create "${name}" \
      --replication-policy=user-managed --locations="${REGION}" >/dev/null
    echo "    created"
  fi

  if [[ -z "${ROTATE}" ]] && has_version "${name}"; then
    echo "    has a value; kept"
  else
    case "${name}" in
      "${SECRET_CONNECT_CLIENT_SECRET}") file="${CONNECT_SECRET_FILE:-}" ;;
      *) file="${VAULT_SECRET_FILE:-}" ;;
    esac
    value="$(read_value "${name}" "${file}")"
    if [[ -n "${value}" ]]; then
      printf '%s' "${value}" | "${GCLOUD[@]}" secrets versions add "${name}" --data-file=- >/dev/null
      echo "    new version added"
    else
      echo "    skipped; run with --rotate ${name} to add it later"
    fi
    unset value
  fi

  "${GCLOUD[@]}" secrets add-iam-policy-binding "${name}" \
    --member="serviceAccount:${SA_EMAIL}" --role=roles/secretmanager.secretAccessor >/dev/null
  echo "    accessor granted to ${SA_NAME}"
done

echo "Done. Next: ./scripts/cm360-cloud-run/03_build.sh"
