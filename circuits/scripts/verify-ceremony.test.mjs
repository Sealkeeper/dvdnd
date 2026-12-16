import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  blake2bFile,
  extractSnarkjsContributionHashes,
  normalizeContributionHash,
  parseTranscript,
  verifyPtauChecksum,
  verifyTranscriptAgainstLog,
} from "./verify-ceremony.mjs";

const CIRCUITS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(CIRCUITS_DIR, "..");

test("parses the committed circuits/ceremony/TRANSCRIPT.md and matches build/residence_final.zkey BLAKE2b", async () => {
  const md = readFileSync(join(CIRCUITS_DIR, "ceremony/TRANSCRIPT.md"), "utf8");
  const parsed = parseTranscript(md);

  assert.equal(parsed.contributions.length, 1);
  assert.equal(parsed.contributions[0].index, 1);
  assert.match(parsed.contributions[0].contributor, /Claude/);
  assert.equal(parsed.contributions[0].hash.split(" ").length, 16);

  assert.deepEqual(parsed.beacon, {
    ledger: 65131374,
    hash: "d7a7cd92f675e208062c4f923a7c5497f0f8bf8744a0347685b5e6554cf2ce31",
  });
  assert.equal(parsed.finalZkeyBlake2bPrefix, "3469b0628ca5491503c4bb3bafa3772d");

  const actualDigest = await blake2bFile(join(CIRCUITS_DIR, "build/residence_final.zkey"));
  assert.ok(
    actualDigest.startsWith(parsed.finalZkeyBlake2bPrefix),
    `Expected residence_final.zkey blake2b to start with ${parsed.finalZkeyBlake2bPrefix}, got ${actualDigest.slice(0, 32)}`,
  );
});

test("rejects non-sequential contribution numbers and malformed hashes in TRANSCRIPT.md", () => {
  const validHash = "02d9c827 c5b2f1a5 6beb2207 48c2fc66 9016dc43 0331a80a 55dfd878 123a3e99 3255b125 dcda9d21 5ec48f34 6024382b 7ae4844e 691d45fb 9eb464bf 1a5a68ab";
  assert.throws(
    () =>
      parseTranscript(`
| # | Contributor | Date (UTC) | Contribution hash |
|---|---|---|---|
| 1 | Alice | 2026-10-25 15:35 | \`${validHash}\` |
| 3 | Bob | 2026-10-26 10:00 | \`${validHash}\` |
`),
    /sequential/,
  );

  assert.throws(() => normalizeContributionHash("deadbeef"), /Expected 128 hex/);
});

test("extracts multi-contributor hashes from snarkjs zkey verify log and rejects tampering", () => {
  const hash1 = "02d9c827 c5b2f1a5 6beb2207 48c2fc66 9016dc43 0331a80a 55dfd878 123a3e99 3255b125 dcda9d21 5ec48f34 6024382b 7ae4844e 691d45fb 9eb464bf 1a5a68ab";
  const hash2 = "11111111 22222222 33333333 44444444 55555555 66666666 77777777 88888888 99999999 aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeee ffffffff 00000000";

  const mockLog = `
[INFO]  snarkJS: contribution #1 Claude:
                Contribution Hash:
                02d9c827 c5b2f1a5 6beb2207 48c2fc66
                9016dc43 0331a80a 55dfd878 123a3e99
                3255b125 dcda9d21 5ec48f34 6024382b
                7ae4844e 691d45fb 9eb464bf 1a5a68ab
[INFO]  snarkJS: contribution #2 Independent Contributor:
                Contribution Hash:
                11111111 22222222 33333333 44444444
                55555555 66666666 77777777 88888888
                99999999 aaaaaaaa bbbbbbbb cccccccc
                dddddddd eeeeeeee ffffffff 00000000
[INFO]  snarkJS: ZKey Ok!
`;

  const extracted = extractSnarkjsContributionHashes(mockLog);
  assert.deepEqual(extracted, [hash1, hash2]);

  const transcript = parseTranscript(`
| # | Contributor | Date (UTC) | Contribution hash |
|---|---|---|---|
| 1 | Claude | 2026-10-25 15:35 | \`${hash1}\` |
| 2 | Independent Contributor | 2026-12-16 12:00 | \`${hash2}\` |
`);

  const summary = verifyTranscriptAgainstLog(transcript, mockLog);
  assert.deepEqual(summary, { verifiedContributions: 2, totalEntriesInZkey: 2 });

  // Tampered second hash must fail verification.
  const tamperedLog = mockLog.replace("11111111", "deadbeef");
  assert.throws(() => verifyTranscriptAgainstLog(transcript, tamperedLog), /hash mismatch/);

  // Missing "ZKey Ok!" must fail verification.
  assert.throws(() => verifyTranscriptAgainstLog(transcript, mockLog.replace("ZKey Ok!", "")), /ZKey Ok/);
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

test("snarkjs can apply a fresh independent phase-2 contribution on top of residence_final.zkey", async () => {
  const snarkjs = await import("snarkjs");
  const dir = mkdtempSync(join(tmpdir(), "dvdnd-contrib-test-"));
  try {
    const prevZkey = join(CIRCUITS_DIR, "build/residence_final.zkey");
    const nextZkey = join(dir, "residence_0002.zkey");
    const logs = [];
    const logger = {
      info: (...args) => logs.push(args.join(" ")),
      debug: (...args) => logs.push(args.join(" ")),
      warn: (...args) => logs.push(args.join(" ")),
      error: (...args) => logs.push(args.join(" ")),
    };

    const contribBytes = await snarkjs.zKey.contribute(
      prevZkey,
      nextZkey,
      "Test Independent Contributor",
      "local-test-entropy-never-reused",
      logger,
    );
    assert.ok(contribBytes instanceof Uint8Array && contribBytes.length === 64);

    const hashes = extractSnarkjsContributionHashes(logs.join("\n"));
    assert.equal(hashes.length, 1);
    assert.equal(hashes[0].split(" ").length, 16);

    const vk = await snarkjs.zKey.exportVerificationKey(nextZkey);
    assert.equal(vk.protocol, "groth16");
    assert.equal(vk.curve, "bn128");
    assert.equal(vk.nPublic, 5);
  } finally {
    await globalThis.curve_bn128?.terminate?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CONTRIBUTING-CEREMONY.md, contribute.sh, and ceremony-verify.yml contain required workflow elements", () => {
  const doc = readFileSync(join(REPO_ROOT, "CONTRIBUTING-CEREMONY.md"), "utf8");
  assert.match(doc, /contribute\.sh/);
  assert.match(doc, /TRANSCRIPT\.md/);
  assert.match(doc, /Stellar mainnet ledger/i);
  assert.match(doc, /snarkjs zkey beacon/);

  const script = readFileSync(join(CIRCUITS_DIR, "scripts/contribute.sh"), "utf8");
  assert.match(script, /verify-ceremony\.mjs/);
  assert.match(script, /(\$SNARKJS|snarkjs) zkey contribute/);
  assert.match(script, /unset ENTROPY/);

  const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ceremony-verify.yml"), "utf8");
  assert.match(ci, /circuits\/ceremony\/\*\*/);
  assert.match(ci, /verify-ceremony\.mjs/);
  assert.match(ci, /verify-ceremony\.test\.mjs/);
});

test("parses real snarkjs.zKey.verifyFromR1cs reverse-ordered output (no 'Contribution Hash' label) and verifies beacon", () => {
  const md = readFileSync(join(CIRCUITS_DIR, "ceremony/TRANSCRIPT.md"), "utf8");
  const transcript = parseTranscript(md);
  const hash1 = transcript.contributions[0].hash;
  const beaconContribHash = "aaaa1111 bbbb2222 cccc3333 dddd4444 eeee5555 ffff6666 00007777 11118888 22229999 3333aaaa 4444bbbb 5555cccc 6666dddd 7777eeee 8888ffff 99990000";

  // Exact format emitted by snarkjs phase2verifyFromInit: Circuit Hash, then contributions in reverse (#2 -> #1), then ZKey Ok!
  const realVerifyLog = [
    "Circuit Hash: ",
    "\t\t 7017df6c cd56a41f a273ea37 a4acc7af",
    "\t\t 00112233 44556677 8899aabb ccddeeff",
    "\t\t 11223344 55667788 99aabbcc ddeeff00",
    "\t\t 22334455 66778899 aabbccdd eeff0011",
    "-------------------------",
    "contribution #2 Stellar ledger 65131374:",
    "\t\t aaaa1111 bbbb2222 cccc3333 dddd4444",
    "\t\t eeee5555 ffff6666 00007777 11118888",
    "\t\t 22229999 3333aaaa 4444bbbb 5555cccc",
    "\t\t 6666dddd 7777eeee 8888ffff 99990000",
    "Beacon generator: d7a7cd92f675e208062c4f923a7c5497f0f8bf8744a0347685b5e6554cf2ce31",
    "Beacon iterations Exp: 10",
    "-------------------------",
    "contribution #1 Claude (dvdnd build session):",
    "\t\t 02d9c827 c5b2f1a5 6beb2207 48c2fc66",
    "\t\t 9016dc43 0331a80a 55dfd878 123a3e99",
    "\t\t 3255b125 dcda9d21 5ec48f34 6024382b",
    "\t\t 7ae4844e 691d45fb 9eb464bf 1a5a68ab",
    "-------------------------",
    "ZKey Ok!",
  ].join("\n");

  const extracted = extractSnarkjsContributionHashes(realVerifyLog);
  assert.deepEqual(extracted, [hash1, beaconContribHash]);

  const summary = verifyTranscriptAgainstLog(transcript, realVerifyLog, { requireFinalBeacon: true });
  assert.deepEqual(summary, { verifiedContributions: 1, totalEntriesInZkey: 2 });

  const tampered = realVerifyLog.replace("02d9c827", "deadbeef");
  assert.throws(() => verifyTranscriptAgainstLog(transcript, tampered, { requireFinalBeacon: true }), /hash mismatch/);
});
