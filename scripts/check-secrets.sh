#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TMP_CLEAN="$(mktemp "${TMPDIR:-/tmp}/cinepull-secret-scan.XXXXXX")"
trap 'rm -f "$TMP_CLEAN"' EXIT

FILES=()
while IFS= read -r line; do
  [ -n "$line" ] && FILES+=("$line")
done < <(
  {
    git ls-files
    git diff --cached --name-only
    git ls-files --others --exclude-standard
  } 2>/dev/null | sort -u
)

FORBIDDEN_PATHS_RE='^(\.env|\.env\.local|\.env\.production|secrets(/|$)|data(/|$)|\.data-tmp(/|$))'
SECRET_RE='(cp_live_[A-Za-z0-9]{20,}|re_[A-Za-z0-9_]{24,}|hf_[A-Za-z0-9]{30,}|ya29\.[A-Za-z0-9_-]{20,}|1//[A-Za-z0-9_-]{30,}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{40,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{30,}\.eyJ[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'

FOUND=0

for f in ${FILES[@]+"${FILES[@]}"}; do
  [ -f "$f" ] || continue

  case "$f" in
    .env.example|.env.test)
      ;;
    *)
      if printf '%s\n' "$f" | grep -Eq "$FORBIDDEN_PATHS_RE"; then
        echo "[check-secrets] ERROR: forbidden tracked/unignored file path: $f" >&2
        FOUND=1
        continue
      fi
      ;;
  esac

  case "$f" in
    *.png|*.jpg|*.jpeg|*.webp|*.ico|*.mp4|*.gif|*.ts|*.tsx|*.mjs|*.js|*.cjs|*.json|*.md|*.yml|*.yaml|*.toml|*.sh|*.css|*.html|*.sql|Dockerfile|.env.example|.env.test)
      ;;
  esac

  case "$f" in
    *.png|*.jpg|*.jpeg|*.webp|*.ico|*.mp4|*.gif|*.woff2|*.ttf|*.lock)
      continue
      ;;
  esac

  # Strip base64 data URIs and documented synthetic test placeholders before scanning
  sed -E \
    -e 's#data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=]+##g' \
    -e 's#test_secret_aabbccddeeff00112233445566778899#__SAFE_TEST_FIXTURE__#g' \
    -e 's#test_hmac_secret_00112233445566778899aabbccddeeff#__SAFE_TEST_FIXTURE__#g' \
    -e 's#cinepull-build-fallback-secret-0000000000000000#__SAFE_TEST_FIXTURE__#g' \
    -e 's#cp_live_(your_key_here|deadbeef00000000|definitely_invalid_key|forged_000000000000|nonexistent_000000|example_[A-Za-z0-9_]+)#__SAFE_TEST_FIXTURE__#g' \
    -e 's#gho_e2e_test_token#__SAFE_TEST_FIXTURE__#g' \
    "$f" > "$TMP_CLEAN" || continue

  if grep -nEq "$SECRET_RE" "$TMP_CLEAN"; then
    LINES="$(grep -nEo "$SECRET_RE" "$TMP_CLEAN" | cut -d: -f1 | tr '\n' ',' | sed 's/,$//')"
    echo "[check-secrets] ERROR: potential secret pattern matched in $f (line(s): $LINES)" >&2
    FOUND=1
  fi
done

if [ "$FOUND" -ne 0 ]; then
  echo "[check-secrets] FAILED: remove secrets before committing." >&2
  exit 1
fi

echo "[check-secrets] OK (${#FILES[@]} files scanned)"
