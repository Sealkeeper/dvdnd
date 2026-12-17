# Contributing to the Residence Circuit Trusted Setup Ceremony

The Groth16 zero-knowledge proof for `circuits/residence.circom` relies on a two-phase trusted setup:

- **Phase 1 (Powers of Tau):** Privacy & Scaling Explorations' Perpetual Powers of Tau (`ppot_0080_13.ptau`, 80 public contributions + Ethereum beacon), pinned by BLAKE2b-512 checksum in `circuits/ceremony/ptau.b2`.
- **Phase 2 (Circuit-specific):** A sequential chain of independent contributions, recorded in `circuits/ceremony/TRANSCRIPT.md` and closed by a public Stellar mainnet ledger hash beacon.

As long as **at least one** Phase-2 contributor generates unpredictable entropy and destroys it after contributing, no one can forge a residence proof.

---

## Chain Model & Committed File Locations

- **How beacon entries are handled:** The baseline `.zkey` committed on `main` (`circuits/build/residence_final.zkey`) already contains contribution `#1` followed by the Round-1 Stellar mainnet beacon (`ledger 65131374`). New contributors extend directly on top of that `.zkey` (or the latest `circuits/ceremony/residence_NNNN.zkey`), producing `#1 → Round-1 beacon → #2 → #3 → … → final closing beacon`. Extending a Groth16 Phase-2 chain after a beacon entry is cryptographically sound: `circuits/scripts/verify-ceremony.mjs` explicitly identifies `type == 1` beacon entries (`Beacon generator:`) in `snarkjs` output, verifies every beacon entry in order against the `## Beacon` declarations in `circuits/ceremony/TRANSCRIPT.md`, matches all non-beacon contribution entries 1:1 against the `## Phase 2` table, and—when `--require-beacon` is passed—additionally requires the **final** entry in the `.zkey` to be the latest declared closing beacon.
- **One committed location for in-progress contributions:** Contributor `.zkey` files are written to and committed at **`circuits/ceremony/residence_NNNN.zkey`** (tracked in git and automatically picked up by `.github/workflows/ceremony-verify.yml`). `circuits/build/ceremony/` remains git-ignored as local scratch space for `circuits/scripts/ceremony.sh`, and `circuits/build/residence_final.zkey` remains untouched until the coordinator applies the final closing beacon.

---

## Prerequisites

- **Node.js 22+** and **pnpm** (`corepack enable`)
- **`circom` 2.2.3** (to compile `residence.circom` into `build/residence.r1cs` so you verify the circuit locally)
- **`bash`** and **`curl`**

Install circuit dependencies:

```bash
cd circuits
pnpm install --frozen-lockfile
```

---

## Step-by-Step Contribution Guide

### 1. Coordinate your turn

Phase-2 contributions are strictly sequential (`ceremony/residence_0002.zkey` → `ceremony/residence_0003.zkey` → …). Before starting, comment on the active ceremony coordination issue (e.g. `#10`) to reserve the next slot and confirm you have pulled the latest `main`.

### 2. Run `contribute.sh` on your own machine

Run the contributor script from the repository root (or inside `circuits/`):

```bash
bash circuits/scripts/contribute.sh \
  --name "Your Name (@github-handle)"
```

You can also point explicitly to a local `.zkey` or URL if needed:

```bash
bash circuits/scripts/contribute.sh \
  --name "Your Name (@github-handle)" \
  --zkey circuits/ceremony/residence_0002.zkey
```

What `contribute.sh` does automatically:
1. Selects the latest committed `.zkey` (`circuits/ceremony/residence_NNNN.zkey` if present, otherwise `circuits/build/residence_final.zkey`; or uses `--zkey` / `--zkey-url`).
2. Downloads Phase-1 `ppot_0080_13.ptau` if missing and verifies it against `circuits/ceremony/ptau.b2`.
3. Compiles `residence.circom` (if `build/residence.r1cs` is absent) and runs `node scripts/verify-ceremony.mjs` (`snarkjs.zKey.verifyFromR1cs`) to verify the entire existing Phase-2 chain (including prior beacon entries) matches `circuits/ceremony/TRANSCRIPT.md`.
4. Invokes `node scripts/contribute-zkey.mjs` directly against the `snarkjs.zKey.contribute` Node API. Entropy is generated in-process from `crypto.randomBytes(64)` plus optional hidden interactive TTY input—it is never passed via CLI `-e=` arguments, environment variables, or printed to the terminal.
5. Writes your new `.zkey` to **`circuits/ceremony/residence_NNNN.zkey`** and prints its full BLAKE2b-512 checksum, your 64-byte **Contribution Hash**, and the exact Markdown row to append to the `## Phase 2` table in `circuits/ceremony/TRANSCRIPT.md`.

### 3. Append your row and verify locally

Append the printed Markdown row to the `## Phase 2` table in `circuits/ceremony/TRANSCRIPT.md`, then verify the updated chain end to end:

```bash
cd circuits
node scripts/verify-ceremony.mjs \
  --zkey ceremony/residence_NNNN.zkey \
  --r1cs build/residence.r1cs \
  --ptau build/ppot_0080_13.ptau \
  --transcript ceremony/TRANSCRIPT.md
```

### 4. Open a Pull Request

Commit your updated transcript and new `.zkey`:

```bash
git add circuits/ceremony/TRANSCRIPT.md circuits/ceremony/residence_NNNN.zkey
```

#### Required PR Format

- **Title:** `ceremony(residence): phase-2 contribution #N (@your-handle)`
- **Files updated:**
  - `circuits/ceremony/TRANSCRIPT.md` — append exactly one row to the `## Phase 2` table:
    ```markdown
    | N | Your Name (@your-handle) | YYYY-MM-DD HH:MM | `<64-byte contribution hash in 16 x 8-hex groups>` |
    ```
  - `circuits/ceremony/residence_NNNN.zkey` — the new `.zkey` file written by `contribute.sh`.
- **PR description checklist:**
  - [ ] Contribution index `#N` matches the next sequential slot.
  - [ ] Contribution hash printed by `contribute.sh` matches the row in `circuits/ceremony/TRANSCRIPT.md`.
  - [ ] Full BLAKE2b-512 checksum of `circuits/ceremony/residence_NNNN.zkey` is pasted in the PR description.
  - [ ] Brief attestation of how entropy was generated and destroyed (e.g., OS CSPRNG + hidden keyboard input on a personal machine; ephemeral VM destroyed).
  - [ ] `Ceremony Verify` GitHub Actions workflow (`snarkjs zkey verify`) is green.

On every PR touching `circuits/ceremony/**`, `.github/workflows/ceremony-verify.yml` compiles `residence.circom`, verifies `ptau.b2`, runs the unit and end-to-end tests (`verify-ceremony.test.mjs`), detects the latest committed `circuits/ceremony/residence_NNNN.zkey`, runs `snarkjs zkey verify` across the entire contribution chain, and confirms every human contribution and beacon hash in `TRANSCRIPT.md` matches the `.zkey`.

---

## Final Beacon Step (Closing the Ceremony)

Once all independent contributors have completed their rounds, the ceremony coordinator closes the Phase-2 chain with a public, unpredictable **Stellar mainnet ledger hash beacon** (using the same method as Round 1):

1. **Stage the latest committed `.zkey` into `build/ceremony/`** for `scripts/ceremony.sh`:
   ```bash
   cd circuits
   mkdir -p build/ceremony
   cp ceremony/residence_NNNN.zkey build/ceremony/
   ```
2. **Commit to a future Stellar mainnet ledger publicly** (at least 20 ledgers ahead, ~2 minutes in the future), wait for it to close on `https://horizon.stellar.org/ledgers/<TARGET_LEDGER>`, and apply the beacon with `2^10` iterations:
   ```bash
   cd circuits
   bash scripts/ceremony.sh beacon
   ```
   (This executes `npx snarkjs zkey beacon <latest.zkey> build/ceremony/residence_beacon.zkey <LEDGER_HASH> 10 -n="Stellar ledger <TARGET_LEDGER>"` and appends the closing `## Beacon` section to `circuits/ceremony/TRANSCRIPT.md`.)
3. **Finalize, export verification keys, and remove intermediate `.zkey` files:**
   ```bash
   cd circuits
   bash scripts/ceremony.sh finish
   bash scripts/copy-to-app.sh
   git rm ceremony/residence_*.zkey
   ```
   This verifies the final beaconed `.zkey`, writes `circuits/build/residence_final.zkey`, exports `build/verification_key.json` and `build/vk_soroban.json`, records the `## Result` BLAKE2b checksum in `circuits/ceremony/TRANSCRIPT.md`, syncs artifacts into `app/public/`, and removes intermediate `ceremony/residence_*.zkey` files (whose full hash chain is preserved inside `residence_final.zkey` and `TRANSCRIPT.md`).
4. **Verify the closed ceremony with `--require-beacon`:**
   ```bash
   cd circuits
   node scripts/verify-ceremony.mjs \
     --require-beacon \
     --zkey build/residence_final.zkey \
     --r1cs build/residence.r1cs \
     --ptau build/ppot_0080_13.ptau \
     --transcript ceremony/TRANSCRIPT.md
   ```
   When no intermediate `ceremony/residence_NNNN.zkey` exists, `.github/workflows/ceremony-verify.yml` runs this exact `--require-beacon` check against `build/residence_final.zkey`.
