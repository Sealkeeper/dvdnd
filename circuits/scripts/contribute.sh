#!/usr/bin/env bash
# Independent Phase-2 contributor script for residence.circom.
#
# Downloads (or uses a local copy of) the latest ceremony .zkey, verifies it
# against circuits/ceremony/TRANSCRIPT.md and the Phase-1 ptau, applies a new
# contribution using entropy generated on the contributor's own machine, and
# prints the contribution hash and transcript row to open a PR with.
#
# Usage:
#   circuits/scripts/contribute.sh --name "Your Name" [--zkey PATH | --zkey-url URL] [--out PATH] [--skip-r1cs-verify]
set -euo pipefail

cd "$(dirname "$0")/.."

B="build"
C="$B/ceremony"
PTAU="$B/ppot_0080_13.ptau"
PTAU_URL="https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_13.ptau"
DEFAULT_ZKEY_URL="https://raw.githubusercontent.com/forever8896/dvdnd/main/circuits/build/residence_final.zkey"
TRANSCRIPT="ceremony/TRANSCRIPT.md"
SNARKJS="npx snarkjs"

NAME=""
ZKEY_PATH=""
ZKEY_URL=""
OUT_PATH=""
SKIP_R1CS_VERIFY=0

usage() {
  cat <<'EOF'
Usage: circuits/scripts/contribute.sh --name "Your Name" [options]

Options:
  --name NAME          Contributor display name or GitHub handle (required)
  --zkey PATH          Path to the latest .zkey file on disk
  --zkey-url URL       URL to download the latest .zkey from
                       (default: latest committed zkey on main)
  --out PATH           Output path for your new .zkey
                       (default: build/ceremony/residence_NNNN.zkey)
  --skip-r1cs-verify   Skip full snarkjs zkey verify if circom/r1cs is unavailable
                       (still verifies TRANSCRIPT.md structure & ptau checksum)
  -h, --help           Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?missing value for --name}"; shift 2 ;;
    --zkey) ZKEY_PATH="${2:?missing value for --zkey}"; shift 2 ;;
    --zkey-url) ZKEY_URL="${2:?missing value for --zkey-url}"; shift 2 ;;
    --out) OUT_PATH="${2:?missing value for --out}"; shift 2 ;;
    --skip-r1cs-verify) SKIP_R1CS_VERIFY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -z "$NAME" ]; then
  echo "Error: --name is required." >&2
  usage >&2
  exit 1
fi

mkdir -p "$C"

# Determine the next sequential contribution index from TRANSCRIPT.md.
NEXT_IDX=$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { parseTranscript } from "./scripts/verify-ceremony.mjs";
  const t = parseTranscript(readFileSync("ceremony/TRANSCRIPT.md", "utf8"));
  process.stdout.write(String(t.contributions.length + 1));
')
NEXT_PAD=$(printf '%04d' "$NEXT_IDX")
PREV_PAD=$(printf '%04d' $((NEXT_IDX - 1)))

# 1. Obtain the latest .zkey (local path or download).
if [ -n "$ZKEY_PATH" ]; then
  if [ ! -f "$ZKEY_PATH" ]; then
    echo "Error: --zkey file not found: $ZKEY_PATH" >&2
    exit 1
  fi
  PREV_ZKEY="$ZKEY_PATH"
else
  URL="${ZKEY_URL:-$DEFAULT_ZKEY_URL}"
  PREV_ZKEY="$C/residence_${PREV_PAD}.zkey"
  echo "Downloading latest .zkey from $URL ..."
  curl -sSfL -o "$PREV_ZKEY" "$URL"
fi

# 2. Ensure Phase-1 ptau is present and matches ceremony/ptau.b2.
if [ ! -f "$PTAU" ]; then
  echo "Downloading Phase-1 powers of tau ($PTAU_URL) ..."
  curl -sSfL -o "$PTAU" "$PTAU_URL"
fi
node --input-type=module -e '
  import { verifyPtauChecksum } from "./scripts/verify-ceremony.mjs";
  await verifyPtauChecksum("build/ppot_0080_13.ptau", "ceremony/ptau.b2");
  console.log("Phase-1 ptau BLAKE2b checksum OK.");
'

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

# 4. Gather local machine entropy (OS CSPRNG + optional user typing) and contribute.
OUT_ZKEY="${OUT_PATH:-$C/residence_${NEXT_PAD}.zkey}"
EXTRA=""
if [ -t 0 ]; then
  read -r -s -p "Type some random text (optional), then press Enter: " EXTRA
  echo
fi
OS_ENTROPY=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(64).toString("hex"))')
ENTROPY="${OS_ENTROPY}${EXTRA}"
unset OS_ENTROPY EXTRA

echo "Contributing as \"$NAME\" -> $OUT_ZKEY ..."
LOG=$($SNARKJS zkey contribute "$PREV_ZKEY" "$OUT_ZKEY" --name="$NAME" -e="$ENTROPY")
unset ENTROPY

CONTRIB_HASH=$(printf '%s\n' "$LOG" | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { extractSnarkjsContributionHashes } from "./scripts/verify-ceremony.mjs";
  const hashes = extractSnarkjsContributionHashes(readFileSync(0, "utf8"));
  if (!hashes.length) { console.error("Failed to extract contribution hash"); process.exit(1); }
  process.stdout.write(hashes[hashes.length - 1]);
')
OUT_BLAKE2B=$(node --input-type=module -e '
  import { blake2bFile } from "./scripts/verify-ceremony.mjs";
  process.stdout.write(await blake2bFile(process.argv[1]));
' "$OUT_ZKEY")
DATE_UTC=$(date -u "+%Y-%m-%d %H:%M")

echo ""
echo "=== Contribution complete ==="
echo "Output file:       $OUT_ZKEY"
echo "Output BLAKE2b:    $OUT_BLAKE2B"
echo "Contribution hash: $CONTRIB_HASH"
echo ""
echo "Append this row to circuits/ceremony/TRANSCRIPT.md:"
echo "| $NEXT_IDX | $NAME | $DATE_UTC | \`$CONTRIB_HASH\` |"
