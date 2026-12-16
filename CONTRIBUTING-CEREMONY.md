# Contributing to the Residence Circuit Trusted Setup Ceremony

The Groth16 zero-knowledge proof for `circuits/residence.circom` relies on a two-phase trusted setup:

- **Phase 1 (Powers of Tau):** Privacy & Scaling Explorations' Perpetual Powers of Tau (`ppot_0080_13.ptau`, 80 public contributions + Ethereum beacon), pinned by BLAKE2b-512 checksum in `circuits/ceremony/ptau.b2`.
- **Phase 2 (Circuit-specific):** A sequential chain of independent contributions, recorded in `circuits/ceremony/TRANSCRIPT.md` and closed by a public Stellar mainnet ledger hash beacon.

As long as **at least one** Phase-2 contributor generates unpredictable entropy and destroys it after contributing, no one can forge a residence proof.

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

Phase-2 contributions are strictly sequential (`residence_0001.zkey` → `residence_0002.zkey` → …). Before starting, comment on the active ceremony coordination issue (e.g. `#10`) to reserve the next slot and confirm the URL/checksum of the latest `.zkey`.

### 2. Run `contribute.sh` on your own machine

Run the contributor script from the repository root (or inside `circuits/`):

```bash
bash circuits/scripts/contribute.sh \
  --name "Your Name (@github-handle)" \
  --zkey-url "<URL_OF_LATEST_ZKEY>"
```

Or if you already downloaded the previous `.zkey` locally:

```bash
bash circuits/scripts/contribute.sh \
  --name "Your Name (@github-handle)" \
  --zkey /path/to/residence_0001.zkey
```

What `contribute.sh` does automatically:
1. Downloads the latest `.zkey` (if `--zkey` is not provided) and Phase-1 `ppot_0080_13.ptau`.
2. Verifies `ppot_0080_13.ptau` against `circuits/ceremony/ptau.b2`.
3. Compiles `residence.circom` and runs `node scripts/verify-ceremony.mjs` (`snarkjs zkey verify`) to verify the entire existing Phase-2 chain matches `circuits/ceremony/TRANSCRIPT.md`.
4. Combines 64 bytes from your OS CSPRNG (`crypto.randomBytes(64)`) with optional random text you type interactively, runs `snarkjs zkey contribute`, and immediately unsets the entropy variables without writing them to disk.
5. Prints your new `.zkey` path (`circuits/build/ceremony/residence_NNNN.zkey`), its full BLAKE2b-512 checksum, your 64-byte **Contribution Hash**, and the exact Markdown row to append to `circuits/ceremony/TRANSCRIPT.md`.

### 3. Verify your output locally

Before opening a PR, verify the new `.zkey` chain end to end:

```bash
cd circuits
node scripts/verify-ceremony.mjs \
  --zkey build/ceremony/residence_NNNN.zkey \
  --r1cs build/residence.r1cs \
  --ptau build/ppot_0080_13.ptau \
  --transcript ceremony/TRANSCRIPT.md
```

### 4. Open a Pull Request

Append the printed row to the Phase-2 table in `circuits/ceremony/TRANSCRIPT.md` and commit your updated `.zkey` (or attach its verified artifact link per the ceremony coordinator's instructions).

#### Required PR Format

- **Title:** `ceremony(residence): phase-2 contribution #N (@your-handle)`
- **Files updated:**
  - `circuits/ceremony/TRANSCRIPT.md` — append exactly one row to the `## Phase 2` table:
    ```markdown
    | N | Your Name (@your-handle) | YYYY-MM-DD HH:MM | `<64-byte contribution hash in 16 x 8-hex groups>` |
    ```
  - Updated `.zkey` artifact (`circuits/build/residence_final.zkey` or `circuits/build/ceremony/residence_NNNN.zkey` as coordinated).
- **PR description checklist:**
  - [ ] Contribution index `#N` matches the next sequential slot.
  - [ ] Contribution hash printed by `contribute.sh` matches the row in `circuits/ceremony/TRANSCRIPT.md`.
  - [ ] Full BLAKE2b-512 checksum of the `.zkey` output is pasted in the PR description.
  - [ ] Brief attestation of how entropy was generated and destroyed (e.g., OS CSPRNG + keyboard input on a personal machine; terminal history cleared / ephemeral VM destroyed).
  - [ ] `Ceremony Verify` GitHub Actions workflow (`snarkjs zkey verify`) is green.

On every PR touching `circuits/ceremony/**`, `.github/workflows/ceremony-verify.yml` compiles `residence.circom`, verifies `ptau.b2`, runs `snarkjs zkey verify` across the entire contribution chain, and confirms every hash in `TRANSCRIPT.md` matches the `.zkey`.

---

## Final Beacon Step (Closing the Ceremony)

Once all independent contributors have completed their rounds, the ceremony coordinator closes the Phase-2 chain with a public, unpredictable **Stellar mainnet ledger hash beacon** (using the same method as Round 1):

1. **Commit to a future Stellar mainnet ledger publicly** (at least 20 ledgers ahead, ~2 minutes in the future) by recording the chosen target ledger number and current latest ledger + UTC timestamp in `circuits/ceremony/TRANSCRIPT.md` before that ledger closes.
2. **Wait for the target ledger to close** on `https://horizon.stellar.org/ledgers/<TARGET_LEDGER>` and record its 64-character hex `hash`.
3. **Apply the beacon with `2^10` iterations** (matching `circuits/scripts/ceremony.sh beacon`):
   ```bash
   cd circuits
   bash scripts/ceremony.sh beacon
   ```
   (Which executes `npx snarkjs zkey beacon <latest.zkey> build/ceremony/residence_beacon.zkey <LEDGER_HASH> 10 -n="Stellar ledger <TARGET_LEDGER>"` and appends the `## Beacon` section to `circuits/ceremony/TRANSCRIPT.md`.)
4. **Finalize and export verification keys:**
   ```bash
   cd circuits
   bash scripts/ceremony.sh finish
   bash scripts/copy-to-app.sh
   ```
   This verifies the final beaconed `.zkey` (`snarkjs zkey verify`), copies it to `circuits/build/residence_final.zkey`, exports `build/verification_key.json` and `build/vk_soroban.json`, records the `## Result` BLAKE2b checksum in `circuits/ceremony/TRANSCRIPT.md`, and syncs the artifacts into `app/public/`.
5. **Verify the closed ceremony with `--require-beacon`:**
   ```bash
   cd circuits
   node scripts/verify-ceremony.mjs \
     --require-beacon \
     --zkey build/residence_final.zkey \
     --r1cs build/residence.r1cs \
     --ptau build/ppot_0080_13.ptau \
     --transcript ceremony/TRANSCRIPT.md
   ```
