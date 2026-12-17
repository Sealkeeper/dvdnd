#!/usr/bin/env bash
# Independent Phase-2 contributor script for residence.circom.
#
# Uses (or downloads) the latest ceremony .zkey, verifies it against
# circuits/ceremony/TRANSCRIPT.md and the Phase-1 ptau, applies a new
# contribution in-process via scripts/contribute-zkey.mjs (never passing
# entropy on CLI flags), writes the committed artifact to
# circuits/ceremony/residence_NNNN.zkey, and prints the transcript row.
#
# Usage:
#   circuits/scripts/contribute.sh --name "Your Name" [options]
set -euo pipefail

CALLER_PWD="$PWD"
cd "$(dirname "$0")/.."

B="build"
SCRATCH_DIR="$B/ceremony"
COMMITTED_DIR="ceremony"
PTAU="$B/ppot_0080_13.ptau"
PTAU_URL="https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_13.ptau"
DEFAULT_ZKEY_URL="https://raw.githubusercontent.com/forever8896/dvdnd/main/circuits/build/residence_final.zkey"
TRANSCRIPT="ceremony/TRANSCRIPT.md"

NAME=""
ZKEY_PATH=""
ZKEY_URL=""
OUT_PATH=""
SKIP_R1CS_VERIFY=0
NO_PROMPT=0

resolve_caller_path() {
  local raw="$1"
  local must_exist="${2:-0}"
  if [ -z "$raw" ]; then
    return 0
  fi
  case "$raw" in
    /*|[A-Za-z]:/*|[A-Za-z]:\\*)
      printf '%s' "$raw"
      return 0
      ;;
  esac
  if [ "$must_exist" -eq 1 ]; then
    if [ -f "$CALLER_PWD/$raw" ]; then
      printf '%s' "$CALLER_PWD/$raw"
    else
      printf '%s' "$raw"
    fi
  else
    printf '%s' "$CALLER_PWD/$raw"
  fi
}

usage() {
  cat <<'EOF'
Usage: circuits/scripts/contribute.sh --name "Your Name" [options]

Options:
  --name NAME          Contributor display name or GitHub handle (required)
  --zkey PATH          Path to the latest .zkey file on disk
                       (default: latest local ceremony/residence_NNNN.zkey or build/residence_final.zkey)
  --zkey-url URL       URL to download the latest .zkey from
  --out PATH           Output path for your new .zkey
                       (default: ceremony/residence_NNNN.zkey — committed in git)
  --transcript PATH    Path to TRANSCRIPT.md (default: ceremony/TRANSCRIPT.md)
  --ptau PATH          Path to ppot_0080_13.ptau (default: build/ppot_0080_13.ptau)
  --skip-r1cs-verify   Skip full snarkjs zkey verify if circom/r1cs is unavailable
                       (still verifies TRANSCRIPT.md structure & ptau checksum)
  --no-prompt          Skip interactive keyboard entropy prompt (uses OS CSPRNG only)
  -h, --help           Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?missing value for --name}"; shift 2 ;;
    --zkey) ZKEY_PATH="${2:?missing value for --zkey}"; shift 2 ;;
    --zkey-url) ZKEY_URL="${2:?missing value for --zkey-url}"; shift 2 ;;
    --out) OUT_PATH="${2:?missing value for --out}"; shift 2 ;;
    --transcript) TRANSCRIPT="$(resolve_caller_path "${2:?missing value for --transcript}" 1)"; shift 2 ;;
    --ptau) PTAU="$(resolve_caller_path "${2:?missing value for --ptau}" 1)"; shift 2 ;;
    --skip-r1cs-verify) SKIP_R1CS_VERIFY=1; shift ;;
    --no-prompt) NO_PROMPT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -z "$NAME" ]; then
  echo "Error: --name is required." >&2
  usage >&2
  exit 1
fi

mkdir -p "$B" "$SCRATCH_DIR" "$COMMITTED_DIR"

# Determine the next sequential contribution index from TRANSCRIPT.md.
NEXT_IDX=$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { parseTranscript } from "./scripts/verify-ceremony.mjs";
  const t = parseTranscript(readFileSync(process.argv[1], "utf8"));
  process.stdout.write(String(t.contributions.length + 1));
' "$TRANSCRIPT")
NEXT_PAD=$(printf '%04d' "$NEXT_IDX")
PREV_PAD=$(printf '%04d' $((NEXT_IDX - 1)))

# 1. Obtain the latest .zkey (explicit local path, explicit URL, local committed zkey, or download).
if [ -n "$ZKEY_PATH" ]; then
  ZKEY_PATH="$(resolve_caller_path "$ZKEY_PATH" 1)"
  if [ ! -f "$ZKEY_PATH" ]; then
    echo "Error: --zkey file not found: $ZKEY_PATH" >&2
    exit 1
  fi
  PREV_ZKEY="$ZKEY_PATH"
elif [ -n "$ZKEY_URL" ]; then
  PREV_ZKEY="$SCRATCH_DIR/prev_${PREV_PAD}.zkey"
  echo "Downloading latest .zkey from $ZKEY_URL ..."
  curl -sSfL -o "$PREV_ZKEY" "$ZKEY_URL"
elif ls "$COMMITTED_DIR"/residence_[0-9][0-9][0-9][0-9].zkey >/dev/null 2>&1; then
  PREV_ZKEY=$(ls "$COMMITTED_DIR"/residence_[0-9][0-9][0-9][0-9].zkey | sort | tail -1)
  echo "Using latest local ceremony zkey: $PREV_ZKEY"
elif [ -f "$B/residence_final.zkey" ]; then
  PREV_ZKEY="$B/residence_final.zkey"
  echo "Using committed baseline zkey: $PREV_ZKEY"
else
  PREV_ZKEY="$SCRATCH_DIR/prev_${PREV_PAD}.zkey"
  echo "Downloading latest .zkey from $DEFAULT_ZKEY_URL ..."
  curl -sSfL -o "$PREV_ZKEY" "$DEFAULT_ZKEY_URL"
fi

# 2. Ensure Phase-1 ptau is present and matches ceremony/ptau.b2.
if [ ! -f "$PTAU" ]; then
  echo "Downloading Phase-1 powers of tau ($PTAU_URL) ..."
  curl -sSfL -o "$PTAU" "$PTAU_URL"
fi
node --input-type=module -e '
  import { verifyPtauChecksum } from "./scripts/verify-ceremony.mjs";
  await verifyPtauChecksum(process.argv[1], "ceremony/ptau.b2");
  console.log("Phase-1 ptau BLAKE2b checksum OK.");
' "$PTAU"

# 3. Verify the incoming .zkey against TRANSCRIPT.md before contributing.
if [ "$SKIP_R1CS_VERIFY" -eq 0 ]; then
  if [ ! -f "$B/residence.r1cs" ]; then
    if command -v circom >/dev/null 2>&1; then
      echo "Compiling residence.circom to build/residence.r1cs ..."
      bash scripts/build.sh
    else
      echo "Error: build/residence.r1cs not found and circom is not installed." >&2
      echo "Install circom 2.2.3 (see CONTRIBUTING-CEREMONY.md) or pass --skip-r1cs-verify." >&2
      exit 1
    fi
  fi
  echo "Verifying incoming .zkey against $TRANSCRIPT ..."
  node scripts/verify-ceremony.mjs --zkey "$PREV_ZKEY" --r1cs "$B/residence.r1cs" --ptau "$PTAU" --transcript "$TRANSCRIPT"
else
  echo "Checking transcript structure (--skip-r1cs-verify set) ..."
  node scripts/verify-ceremony.mjs --transcript-only --transcript "$TRANSCRIPT" --zkey "$PREV_ZKEY"
fi

# 4. Contribute in-process via Node API (entropy never touches argv, env, or terminal output).
if [ -n "$OUT_PATH" ]; then
  OUT_ZKEY="$(resolve_caller_path "$OUT_PATH" 0)"
else
  OUT_ZKEY="$COMMITTED_DIR/residence_${NEXT_PAD}.zkey"
fi

CONTRIB_ARGS=(--in "$PREV_ZKEY" --out "$OUT_ZKEY" --name "$NAME" --json)
if [ "$NO_PROMPT" -eq 1 ]; then
  CONTRIB_ARGS+=(--no-prompt)
fi

echo "Contributing as \"$NAME\" -> $OUT_ZKEY ..."
CONTRIB_JSON=$(node scripts/contribute-zkey.mjs "${CONTRIB_ARGS[@]}")

CONTRIB_HASH=$(printf '%s' "$CONTRIB_JSON" | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const parsed = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(parsed.contributionHash);
')
OUT_BLAKE2B=$(printf '%s' "$CONTRIB_JSON" | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const parsed = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(parsed.outBlake2b);
')
DATE_UTC=$(date -u "+%Y-%m-%d %H:%M")

echo ""
echo "=== Contribution complete ==="
echo "Output file:       $OUT_ZKEY"
echo "Output BLAKE2b:    $OUT_BLAKE2B"
echo "Contribution hash: $CONTRIB_HASH"
echo ""
echo "Append this row to the Phase 2 table in circuits/ceremony/TRANSCRIPT.md:"
echo "| $NEXT_IDX | $NAME | $DATE_UTC | \`$CONTRIB_HASH\` |"
