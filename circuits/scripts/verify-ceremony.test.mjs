import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { contributeZkey } from "./contribute-zkey.mjs";
import {
  blake2bFile,
  extractSnarkjsContributionHashes,
  extractSnarkjsEntries,
  normalizeContributionHash,
  parseTranscript,
  readFileAsMem,
  verifyPtauChecksum,
  verifyTranscriptAgainstLog,
  verifyZkeyFull,
} from "./verify-ceremony.mjs";

const CIRCUITS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(CIRCUITS_DIR, "..");

const HASH_1 =
  "02d9c827 c5b2f1a5 6beb2207 48c2fc66 9016dc43 0331a80a 55dfd878 123a3e99 3255b125 dcda9d21 5ec48f34 6024382b 7ae4844e 691d45fb 9eb464bf 1a5a68ab";
const HASH_2 =
  "11111111 22222222 33333333 44444444 55555555 66666666 77777777 88888888 99999999 aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeee ffffffff 00000000";
const BEACON_1_CONTRIB_HASH =
  "aaaa1111 bbbb2222 cccc3333 dddd4444 eeee5555 ffff6666 00007777 11118888 22229999 3333aaaa 4444bbbb 5555cccc 6666dddd 7777eeee 8888ffff 99990000";
const BEACON_2_CONTRIB_HASH =
  "12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0 12345678 9abcdef0";
const BEACON_1_HEX = "d7a7cd92f675e208062c4f923a7c5497f0f8bf8744a0347685b5e6554cf2ce31";
const BEACON_2_HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const FIXTURE_ROUND1_TRANSCRIPT = `# Residence circuit: trusted setup transcript

Circuit: \`residence.circom\`, r1cs blake2b \`7017df6ccd56a41fa273ea37a4acc7af…\`

## Phase 2

| # | Contributor | Date (UTC) | Contribution hash |
|---|---|---|---|
| 1 | Claude (dvdnd build session) | 2026-10-25 15:35 | \`${HASH_1}\` |

## Beacon

After the last contribution, chose Stellar mainnet ledger **65131374** (latest was 65131354 at 2026-10-25 15:35:55 UTC).
Its hash \`${BEACON_1_HEX}\` ([Horizon](https://horizon.stellar.org/ledgers/65131374)) was applied with 2^10 iterations.

## Result

\`snarkjs zkey verify\` passed on 2026-10-25 15:37 UTC. \`build/residence_final.zkey\` blake2b \`3469b0628ca5491503c4bb3bafa3772d…\`.
`;

const FIXTURE_ROUND2_TRANSCRIPT = `# Residence circuit: trusted setup transcript

Circuit: \`residence.circom\`, r1cs blake2b \`7017df6ccd56a41fa273ea37a4acc7af…\`

## Phase 2

| # | Contributor | Date (UTC) | Contribution hash |
|---|---|---|---|
| 1 | Claude (dvdnd build session) | 2026-10-25 15:35 | \`${HASH_1}\` |
| 2 | Independent Contributor | 2026-12-18 05:00 | \`${HASH_2}\` |

## Beacon

After the last contribution, chose Stellar mainnet ledger **65131374** (latest was 65131354 at 2026-10-25 15:35:55 UTC).
Its hash \`${BEACON_1_HEX}\` ([Horizon](https://horizon.stellar.org/ledgers/65131374)) was applied with 2^10 iterations.
`;

const FIXTURE_CLOSED_ROUND2_TRANSCRIPT = `${FIXTURE_ROUND2_TRANSCRIPT}
## Beacon

After the last contribution, chose Stellar mainnet ledger **69999999** (latest was 69999979 at 2026-12-18 05:10:00 UTC).
Its hash \`${BEACON_2_HEX}\` ([Horizon](https://horizon.stellar.org/ledgers/69999999)) was applied with 2^10 iterations.
`;

function resolveBashExecutable() {
  if (process.env.BASH_BIN) return process.env.BASH_BIN;
  if (process.platform === "win32") {
    const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
    if (existsSync(gitBash)) return gitBash;
  }
  return "bash";
}

function insertPhase2Row(markdown, newRow) {
  const lines = markdown.split(/\r?\n/);
  let lastRowIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\|\s*\d+\s*\|/.test(lines[i].trim())) {
      lastRowIdx = i;
    }
  }
  assert.ok(lastRowIdx >= 0, "Expected at least one existing Phase 2 table row in transcript");
  lines.splice(lastRowIdx + 1, 0, newRow);
  return `${lines.join("\n")}\n`;
}

function formatHashBlock(spaceSeparatedHash) {
  const parts = spaceSeparatedHash.split(" ");
  return [
    `\t\t ${parts.slice(0, 4).join(" ")}`,
    `\t\t ${parts.slice(4, 8).join(" ")}`,
    `\t\t ${parts.slice(8, 12).join(" ")}`,
    `\t\t ${parts.slice(12, 16).join(" ")}`,
  ];
}

test("parses fixture transcripts with single or multiple contributions and beacons", () => {
  const r1 = parseTranscript(FIXTURE_ROUND1_TRANSCRIPT);
  assert.equal(r1.contributions.length, 1);
  assert.equal(r1.contributions[0].index, 1);
  assert.match(r1.contributions[0].contributor, /Claude/);
  assert.equal(r1.contributions[0].hash, HASH_1);
  assert.deepEqual(r1.beacons, [{ ledger: 65131374, hash: BEACON_1_HEX }]);
  assert.deepEqual(r1.beacon, { ledger: 65131374, hash: BEACON_1_HEX });
  assert.equal(r1.finalZkeyBlake2bPrefix, "3469b0628ca5491503c4bb3bafa3772d");
  assert.equal(r1.r1csBlake2bPrefix, "7017df6ccd56a41fa273ea37a4acc7af");

  const r2Closed = parseTranscript(FIXTURE_CLOSED_ROUND2_TRANSCRIPT);
  assert.equal(r2Closed.contributions.length, 2);
  assert.equal(r2Closed.contributions[1].index, 2);
  assert.equal(r2Closed.contributions[1].hash, HASH_2);
  assert.deepEqual(r2Closed.beacons, [
    { ledger: 65131374, hash: BEACON_1_HEX },
    { ledger: 69999999, hash: BEACON_2_HEX },
  ]);
  assert.deepEqual(r2Closed.beacon, { ledger: 69999999, hash: BEACON_2_HEX });
});

test("committed circuits/ceremony/TRANSCRIPT.md remains structurally valid for any N >= 1 rows", () => {
  const liveMd = readFileSync(join(CIRCUITS_DIR, "ceremony/TRANSCRIPT.md"), "utf8");
  const parsed = parseTranscript(liveMd);
  assert.ok(parsed.contributions.length >= 1, "Expected at least 1 contribution row");
  assert.equal(parsed.contributions[0].index, 1);
});

test("rejects non-sequential contribution numbers and malformed hashes in TRANSCRIPT.md", () => {
  assert.throws(
    () =>
      parseTranscript(`
| # | Contributor | Date (UTC) | Contribution hash |
|---|---|---|---|
| 1 | Alice | 2026-10-25 15:35 | \`${HASH_1}\` |
| 3 | Bob | 2026-10-26 10:00 | \`${HASH_1}\` |
`),
    /sequential/,
  );

  assert.throws(() => normalizeContributionHash("deadbeef"), /Expected 128 hex/);
});

test("handles interleaved prior-round beacon entries (#1 -> beacon1 -> #2 -> optional beacon2)", () => {
  const round1Transcript = parseTranscript(FIXTURE_ROUND1_TRANSCRIPT);
  const round2Transcript = parseTranscript(FIXTURE_ROUND2_TRANSCRIPT);
  const round2ClosedTranscript = parseTranscript(FIXTURE_CLOSED_ROUND2_TRANSCRIPT);

  // Reverse-ordered verify log emitted by snarkjs.zKey.verifyFromR1cs:
  // Chain: #1 (human), #2 (Round-1 beacon), #3 (human #2)
  const round2InProgressLog = [
    "Circuit Hash: ",
    "\t\t 7017df6c cd56a41f a273ea37 a4acc7af",
    "-------------------------",
    "contribution #3 Independent Contributor:",
    ...formatHashBlock(HASH_2),
    "-------------------------",
    "contribution #2 Stellar ledger 65131374:",
    ...formatHashBlock(BEACON_1_CONTRIB_HASH),
    `Beacon generator: ${BEACON_1_HEX}`,
    "Beacon iterations Exp: 10",
    "-------------------------",
    "contribution #1 Claude (dvdnd build session):",
    ...formatHashBlock(HASH_1),
    "-------------------------",
    "ZKey Ok!",
  ].join("\n");

  const entries = extractSnarkjsEntries(round2InProgressLog);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].isBeacon, false);
  assert.equal(entries[1].isBeacon, true);
  assert.equal(entries[1].beaconHash, BEACON_1_HEX);
  assert.equal(entries[1].beaconIterationsExp, 10);
  assert.equal(entries[2].isBeacon, false);

  // Non-beacon hashes align 1:1 with TRANSCRIPT.md Phase 2 rows.
  assert.deepEqual(extractSnarkjsContributionHashes(round2InProgressLog), [HASH_1, HASH_2]);

  // Normal verification succeeds for #1 -> beacon1 -> #2.
  const openSummary = verifyTranscriptAgainstLog(round2Transcript, round2InProgressLog);
  assert.deepEqual(openSummary, {
    verifiedContributions: 2,
    verifiedBeacons: 1,
    totalEntriesInZkey: 3,
  });

  // Closing-beacon verification must reject an unclosed chain where #2 follows beacon1.
  assert.throws(
    () => verifyTranscriptAgainstLog(round2Transcript, round2InProgressLog, { requireFinalBeacon: true }),
    /final zkey entry is not that beacon/,
  );

  // Undocumented extra human contribution must be rejected.
  assert.throws(
    () => verifyTranscriptAgainstLog(round1Transcript, round2InProgressLog),
    /non-beacon contribution/,
  );

  // Tampered human hash must be rejected.
  assert.throws(
    () => verifyTranscriptAgainstLog(round2Transcript, round2InProgressLog.replace("11111111", "deadbeef")),
    /hash mismatch/,
  );

  // Tampered beacon hash must be rejected.
  assert.throws(
    () =>
      verifyTranscriptAgainstLog(
        round2Transcript,
        round2InProgressLog.replace(BEACON_1_HEX, "0".repeat(64)),
      ),
    /Beacon #1.*hash mismatch/,
  );

  // Closed Round 2 (#1 -> beacon1 -> #2 -> beacon2) passes both normal and --require-beacon checks.
  const round2ClosedLog = [
    "Circuit Hash: ",
    "\t\t 7017df6c cd56a41f a273ea37 a4acc7af",
    "-------------------------",
    "contribution #4 Stellar ledger 69999999:",
    ...formatHashBlock(BEACON_2_CONTRIB_HASH),
    `Beacon generator: ${BEACON_2_HEX}`,
    "Beacon iterations Exp: 10",
    "-------------------------",
    "contribution #3 Independent Contributor:",
    ...formatHashBlock(HASH_2),
    "-------------------------",
    "contribution #2 Stellar ledger 65131374:",
    ...formatHashBlock(BEACON_1_CONTRIB_HASH),
    `Beacon generator: ${BEACON_1_HEX}`,
    "Beacon iterations Exp: 10",
    "-------------------------",
    "contribution #1 Claude (dvdnd build session):",
    ...formatHashBlock(HASH_1),
    "-------------------------",
    "ZKey Ok!",
  ].join("\n");

  const closedSummary = verifyTranscriptAgainstLog(round2ClosedTranscript, round2ClosedLog, {
    requireFinalBeacon: true,
  });
  assert.deepEqual(closedSummary, {
    verifiedContributions: 2,
    verifiedBeacons: 2,
    totalEntriesInZkey: 4,
  });

  // Missing "ZKey Ok!" must fail verification.
  assert.throws(
    () => verifyTranscriptAgainstLog(round2ClosedTranscript, round2ClosedLog.replace("ZKey Ok!", "")),
    /ZKey Ok/,
  );
});

test("verifyPtauChecksum validates matching and rejects mismatched BLAKE2b digests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dvdnd-ptau-test-"));
  try {
    const fakePtau = join(dir, "sample.ptau");
    const b2File = join(dir, "sample.b2");
    writeFileSync(fakePtau, "deterministic-ptau-bytes");
    const digest = await blake2bFile(fakePtau);
    writeFileSync(b2File, `${digest}  sample.ptau\n`);

    assert.equal(await verifyPtauChecksum(fakePtau, b2File), digest);

    writeFileSync(b2File, `${"0".repeat(128)}  sample.ptau\n`);
    await assert.rejects(() => verifyPtauChecksum(fakePtau, b2File), /PTAU BLAKE2b mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("contributeZkey applies contribution via Node API without leaking entropy and produces valid VK", async () => {
  const snarkjs = await import("snarkjs");
  const dir = mkdtempSync(join(tmpdir(), "dvdnd-contrib-api-test-"));
  const sentinelSecret = "SUPER_SECRET_SENTINEL_ENTROPY_NEVER_LOGGED_98765";
  const capturedLogs = [];
  const logger = {
    info: (...args) => capturedLogs.push(args.join(" ")),
    debug: (...args) => capturedLogs.push(args.join(" ")),
    warn: (...args) => capturedLogs.push(args.join(" ")),
    error: (...args) => capturedLogs.push(args.join(" ")),
  };

  try {
    const prevZkey = join(CIRCUITS_DIR, "build/residence_final.zkey");
    const nextZkey = join(dir, "residence_0002.zkey");
    const res = await contributeZkey({
      prevZkeyPath: prevZkey,
      outZkeyPath: nextZkey,
      name: "Test Independent Contributor",
      extraEntropy: sentinelSecret,
      logger,
    });

    assert.equal(res.contributionHash.split(" ").length, 16);
    assert.match(res.outBlake2b, /^[0-9a-f]{128}$/);
    assert.ok(!capturedLogs.join("\n").includes(sentinelSecret), "Entropy must never appear in logs");

    const updatedMd = insertPhase2Row(
      FIXTURE_ROUND1_TRANSCRIPT,
      `| 2 | Test Independent Contributor | 2026-12-18 05:00 | \`${res.contributionHash}\` |`,
    );
    const parsed = parseTranscript(updatedMd);
    assert.equal(parsed.contributions.length, 2);
    assert.equal(parsed.contributions[1].hash, res.contributionHash);

    const vk = await snarkjs.zKey.exportVerificationKey(readFileAsMem(nextZkey));
    assert.equal(vk.protocol, "groth16");
    assert.equal(vk.curve, "bn128");
    assert.equal(vk.nPublic, 5);
  } finally {
    await globalThis.curve_bn128?.terminate?.();
    globalThis.gc?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: contribute.sh -> append transcript row -> verify-ceremony.mjs -> closing beacon", async (t) => {
  const r1csPath = join(CIRCUITS_DIR, "build/residence.r1cs");
  const ptauPath = join(CIRCUITS_DIR, "build/ppot_0080_13.ptau");

  if (!existsSync(r1csPath) || !existsSync(ptauPath)) {
    if (process.env.CI) {
      assert.fail(`CI must build residence.r1cs and download ppot_0080_13.ptau before running E2E test.`);
    }
    t.skip("Full cryptographic E2E test requires build/residence.r1cs and build/ppot_0080_13.ptau");
    return;
  }

  const bashBin = resolveBashExecutable();
  const dir = mkdtempSync(join(tmpdir(), "dvdnd-e2e-ceremony-"));
  try {
    const tempTranscript = join(dir, "TRANSCRIPT.md");
    const outZkey = join(dir, "residence_0002.zkey");
    const closedZkey = join(dir, "residence_0002_beacon.zkey");

    // Start from the baseline Round-1 transcript fixture (matching committed build/residence_final.zkey).
    writeFileSync(tempTranscript, FIXTURE_ROUND1_TRANSCRIPT, "utf8");

    // 1. Run contribute.sh end to end (verifies incoming baseline zkey, contributes via Node API).
    const contribStdout = execFileSync(
      bashBin,
      [
        "scripts/contribute.sh",
        "--name",
        "E2E Second Contributor (@e2e)",
        "--zkey",
        "build/residence_final.zkey",
        "--out",
        outZkey,
        "--transcript",
        tempTranscript,
        "--ptau",
        ptauPath,
        "--no-prompt",
      ],
      {
        cwd: CIRCUITS_DIR,
        encoding: "utf8",
      },
    );

    assert.ok(existsSync(outZkey), "contribute.sh must write the new .zkey file");
    assert.ok(!contribStdout.includes("-e="), "contribute.sh must never emit CLI -e= entropy flags");

    // 2. Extract the printed Markdown row and append it to the temp TRANSCRIPT.md.
    const rowMatch = contribStdout.match(/^\|\s*2\s*\|.+\|$/m);
    assert.ok(rowMatch, `Expected printed row for contribution #2 in contribute.sh output:\n${contribStdout}`);
    const updatedTranscript = insertPhase2Row(readFileSync(tempTranscript, "utf8"), rowMatch[0]);
    writeFileSync(tempTranscript, updatedTranscript, "utf8");

    // 3. Verify the resulting chain (#1 -> Round-1 beacon -> #2) cryptographically via library and CLI.
    const openRes = await verifyZkeyFull({
      r1csPath,
      ptauPath,
      zkeyPath: outZkey,
      transcriptPath: tempTranscript,
      requireFinalBeacon: false,
    });
    assert.equal(openRes.verifiedContributions, 2);
    assert.equal(openRes.verifiedBeacons, 1);
    assert.equal(openRes.totalEntriesInZkey, 3);

    const cliOut = execFileSync(
      process.execPath,
      [
        "scripts/verify-ceremony.mjs",
        "--zkey",
        outZkey,
        "--r1cs",
        r1csPath,
        "--ptau",
        ptauPath,
        "--transcript",
        tempTranscript,
      ],
      { cwd: CIRCUITS_DIR, encoding: "utf8" },
    );
    assert.match(cliOut, /Ceremony verification OK: 2 transcript contribution\(s\) and 1 beacon\(s\)/);

    // 4. --require-beacon must reject the unclosed chain (contribution #2 follows Round-1 beacon).
    await assert.rejects(
      () =>
        verifyZkeyFull({
          r1csPath,
          ptauPath,
          zkeyPath: outZkey,
          transcriptPath: tempTranscript,
          requireFinalBeacon: true,
        }),
      /final zkey entry is not that beacon/,
    );

    // 5. Apply a closing beacon on top of contribution #2, record it in TRANSCRIPT.md, and verify with --require-beacon.
    const snarkjs = await import("snarkjs");
    const beaconOutMem = { type: "mem" };
    try {
      await snarkjs.zKey.beacon(
        readFileAsMem(outZkey),
        beaconOutMem,
        "Stellar ledger 69999999",
        BEACON_2_HEX,
        10,
        { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
      );
    } finally {
      await globalThis.curve_bn128?.terminate?.();
    }
    writeFileSync(closedZkey, beaconOutMem.data);

    const closedTranscript = `${updatedTranscript}\n## Beacon\n\nAfter the last contribution, chose Stellar mainnet ledger **69999999** (latest was 69999979 at 2026-12-18 05:10:00 UTC).\nIts hash \`${BEACON_2_HEX}\` ([Horizon](https://horizon.stellar.org/ledgers/69999999)) was applied with 2^10 iterations.\n`;
    writeFileSync(tempTranscript, closedTranscript, "utf8");

    const closedRes = await verifyZkeyFull({
      r1csPath,
      ptauPath,
      zkeyPath: closedZkey,
      transcriptPath: tempTranscript,
      requireFinalBeacon: true,
    });
    assert.equal(closedRes.verifiedContributions, 2);
    assert.equal(closedRes.verifiedBeacons, 2);
    assert.equal(closedRes.totalEntriesInZkey, 4);

    // Force GC when --expose-gc is enabled to verify zero unclosed FileHandle errors.
    globalThis.gc?.();
  } finally {
    await globalThis.curve_bn128?.terminate?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CONTRIBUTING-CEREMONY.md, contribute.sh, .gitignore, and ceremony-verify.yml agree on paths and API usage", () => {
  const doc = readFileSync(join(REPO_ROOT, "CONTRIBUTING-CEREMONY.md"), "utf8");
  assert.match(doc, /contribute\.sh/);
  assert.match(doc, /contribute-zkey\.mjs/);
  assert.match(doc, /circuits\/ceremony\/residence_NNNN\.zkey/);
  assert.match(doc, /TRANSCRIPT\.md/);
  assert.match(doc, /Stellar mainnet ledger/i);
  assert.match(doc, /snarkjs zkey beacon/);

  const script = readFileSync(join(CIRCUITS_DIR, "scripts/contribute.sh"), "utf8");
  assert.match(script, /verify-ceremony\.mjs/);
  assert.match(script, /contribute-zkey\.mjs/);
  assert.match(script, /COMMITTED_DIR="ceremony"/);
  assert.ok(!script.includes("-e="), "contribute.sh must not pass entropy via -e= CLI flag");

  const gitignore = readFileSync(join(CIRCUITS_DIR, ".gitignore"), "utf8");
  assert.match(gitignore, /build\/ceremony\//);
  assert.doesNotMatch(gitignore, /^ceremony\//m);

  const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ceremony-verify.yml"), "utf8");
  assert.match(ci, /circuits\/ceremony\/\*\*/);
  assert.match(ci, /ceremony\/residence_\[0-9\]\[0-9\]\[0-9\]\[0-9\]\.zkey/);
  assert.match(ci, /verify-ceremony\.mjs/);
  assert.match(ci, /verify-ceremony\.test\.mjs/);
});
