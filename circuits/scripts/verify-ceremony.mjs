#!/usr/bin/env node
// Verifies the residence.circom phase-2 trusted setup transcript and .zkey chain.
//
// Usage:
//   node scripts/verify-ceremony.mjs --transcript-only
//   node scripts/verify-ceremony.mjs --zkey build/residence_final.zkey --r1cs build/residence.r1cs --ptau build/ppot_0080_13.ptau

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CIRCUITS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Computes the 128-char lowercase hex BLAKE2b-512 digest of a file. */
export function blake2bFile(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash("blake2b512");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rej);
    stream.on("end", () => res(hash.digest("hex")));
  });
}

/** Normalizes a 64-byte snarkjs contribution hash (16 groups of 8 lowercase hex chars). */
export function normalizeContributionHash(raw) {
  const hex = raw.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (hex.length !== 128) {
    throw new Error(`Expected 128 hex characters in contribution hash, got ${hex.length}: "${raw}"`);
  }
  return hex.match(/.{1,8}/g).join(" ");
}

/** Parses circuits/ceremony/TRANSCRIPT.md into structured ceremony metadata. */
export function parseTranscript(markdown) {
  const contributions = [];
  const rowRe = /^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*\|\s*`([^`]+)`\s*\|$/;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(rowRe);
    if (!m) continue;
    const index = Number.parseInt(m[1], 10);
    const contributor = m[2].trim();
    const dateUtc = m[3].trim();
    const hash = normalizeContributionHash(m[4]);
    contributions.push({ index, contributor, dateUtc, hash });
  }

  if (contributions.length === 0) {
    throw new Error("Transcript contains no Phase 2 contribution rows.");
  }

  for (let i = 0; i < contributions.length; i++) {
    const expected = i + 1;
    if (contributions[i].index !== expected) {
      throw new Error(
        `Transcript contribution numbering must be sequential (1..N); expected #${expected} but found #${contributions[i].index}.`,
      );
    }
  }

  const beaconLedgerMatch = markdown.match(/Stellar mainnet ledger \*\*(\d+)\*\*/);
  const beaconHashMatch = markdown.match(/Its hash `([0-9a-f]{64})`/i);
  const beacon =
    beaconLedgerMatch && beaconHashMatch
      ? { ledger: Number.parseInt(beaconLedgerMatch[1], 10), hash: beaconHashMatch[1].toLowerCase() }
      : null;

  const resultMatch = markdown.match(/`build\/residence_final\.zkey` blake2b `([0-9a-f]{32,128})(?:…|\.\.\.)?`/i);
  const finalZkeyBlake2bPrefix = resultMatch ? resultMatch[1].toLowerCase() : null;

  const r1csMatch = markdown.match(/r1cs blake2b `([0-9a-f]{32,128})(?:…|\.\.\.)?`/i);
  const r1csBlake2bPrefix = r1csMatch ? r1csMatch[1].toLowerCase() : null;

  return { contributions, beacon, finalZkeyBlake2bPrefix, r1csBlake2bPrefix };
}

/** Verifies the downloaded Phase-1 ptau file matches circuits/ceremony/ptau.b2. */
export async function verifyPtauChecksum(ptauPath, ptauB2Path) {
  const expectedLine = readFileSync(ptauB2Path, "utf8").trim();
  const expectedHex = expectedLine.split(/\s+/)[0]?.toLowerCase();
  if (!expectedHex || !/^[0-9a-f]{128}$/.test(expectedHex)) {
    throw new Error(`Invalid BLAKE2b checksum entry in ${ptauB2Path}`);
  }
  const actualHex = await blake2bFile(ptauPath);
  if (actualHex !== expectedHex) {
    throw new Error(`PTAU BLAKE2b mismatch: expected ${expectedHex}, got ${actualHex}`);
  }
  return actualHex;
}

/** Extracts all 64-byte contribution hashes reported by `snarkjs zkey verify` or `snarkjs zkey contribute`. */
export function extractSnarkjsContributionHashes(logText) {
  const lines = logText.split(/\r?\n/);
  const entries = [];
  const indexedHeaderRe = /^\s*(?:\[[^\]]+\]\s*)?(?:snarkJS:\s*)?contribution\s+#(\d+)\b/i;
  for (let i = 0; i < lines.length; i++) {
    const indexedMatch = lines[i].match(indexedHeaderRe);
    const isContribHashHeader = /Contribution Hash/i.test(lines[i]);
    if (!indexedMatch && !isContribHashHeader) continue;

    let start = i + 1;
    // Handle combined format where `contribution #N ...:` is immediately followed by `Contribution Hash:`
    if (indexedMatch && start < lines.length && /Contribution Hash/i.test(lines[start])) {
      start += 1;
    }

    const hexParts = [];
    let lastLine = start - 1;
    for (let j = start; j < Math.min(lines.length, start + 8); j++) {
      const cleaned = lines[j].replace(/^\[[^\]]+\]\s*/, "").replace(/snarkJS:\s*/i, "").trim();
      const tokens = cleaned.match(/\b[0-9a-f]{8}\b/gi);
      if (tokens && tokens.length > 0) {
        hexParts.push(...tokens);
        lastLine = j;
        if (hexParts.length >= 16) break;
      } else if (hexParts.length > 0) {
        break;
      }
    }
    if (hexParts.length >= 16) {
      entries.push({
        index: indexedMatch ? Number.parseInt(indexedMatch[1], 10) : null,
        hash: normalizeContributionHash(hexParts.slice(0, 16).join(" ")),
      });
      i = lastLine;
    }
  }
  // snarkjs.zKey.verifyFromR1cs prints contributions in reverse order (#N down to #1);
  // normalize to ascending contribution order (#1..#N) when explicit indices are present.
  if (entries.length > 1 && entries.every((entry) => entry.index !== null)) {
    entries.sort((a, b) => a.index - b.index);
  }
  return entries.map((entry) => entry.hash);
}

/** Checks that a `snarkjs zkey verify` log passed and contains every transcript contribution in order. */
export function verifyTranscriptAgainstLog(transcript, verifyLog, { requireFinalBeacon = false } = {}) {
  if (!/ZKey Ok!/i.test(verifyLog)) {
    throw new Error("snarkjs zkey verify did not report 'ZKey Ok!'.");
  }
  const foundHashes = extractSnarkjsContributionHashes(verifyLog);
  if (foundHashes.length < transcript.contributions.length) {
    throw new Error(
      `zkey contains ${foundHashes.length} contribution(s), fewer than the ${transcript.contributions.length} listed in TRANSCRIPT.md.`,
    );
  }
  for (let i = 0; i < transcript.contributions.length; i++) {
    const expected = transcript.contributions[i];
    const actual = foundHashes[i];
    if (actual !== expected.hash) {
      throw new Error(
        `Contribution #${expected.index} (${expected.contributor}) hash mismatch.\n  transcript: ${expected.hash}\n  zkey:       ${actual}`,
      );
    }
  }
  if (requireFinalBeacon && transcript.beacon) {
    const hasBeaconEntry = foundHashes.length >= transcript.contributions.length + 1;
    const hasBeaconHash = verifyLog.toLowerCase().includes(transcript.beacon.hash.slice(0, 16));
    if (!hasBeaconEntry && !hasBeaconHash) {
      throw new Error(`Transcript declares a final beacon (ledger ${transcript.beacon.ledger}), but it was not found in the zkey log.`);
    }
  }
  return { verifiedContributions: transcript.contributions.length, totalEntriesInZkey: foundHashes.length };
}

/** Runs full cryptographic verification using snarkjs.zKey.verifyFromR1cs. */
export async function verifyZkeyFull({
  r1csPath,
  ptauPath,
  zkeyPath,
  transcriptPath = resolve(CIRCUITS_DIR, "ceremony/TRANSCRIPT.md"),
  ptauB2Path = resolve(CIRCUITS_DIR, "ceremony/ptau.b2"),
  requireFinalBeacon = false,
}) {
  const transcript = parseTranscript(readFileSync(transcriptPath, "utf8"));
  if (ptauB2Path && existsSync(ptauB2Path)) {
    await verifyPtauChecksum(ptauPath, ptauB2Path);
  }
  if (transcript.r1csBlake2bPrefix && existsSync(r1csPath)) {
    const actualR1cs = await blake2bFile(r1csPath);
    if (!actualR1cs.startsWith(transcript.r1csBlake2bPrefix)) {
      throw new Error(`R1CS BLAKE2b mismatch: expected prefix ${transcript.r1csBlake2bPrefix}, got ${actualR1cs.slice(0, 32)}`);
    }
  }

  const snarkjs = await import("snarkjs");
  const logs = [];
  const logger = {
    info: (...args) => logs.push(args.join(" ")),
    debug: (...args) => logs.push(args.join(" ")),
    warn: (...args) => logs.push(args.join(" ")),
    error: (...args) => logs.push(args.join(" ")),
  };

  try {
    const ok = await snarkjs.zKey.verifyFromR1cs(r1csPath, ptauPath, zkeyPath, logger);
    const fullLog = logs.join("\n") + (ok ? "\nZKey Ok!" : "");
    if (!ok) {
      throw new Error(`snarkjs zkey verify returned false.\n${fullLog}`);
    }
    const summary = verifyTranscriptAgainstLog(transcript, fullLog, { requireFinalBeacon });
    const zkeyDigest = await blake2bFile(zkeyPath);
    return { ...summary, zkeyDigest, transcript };
  } finally {
    await globalThis.curve_bn128?.terminate?.();
  }
}

function parseCliArgs(argv) {
  const out = {
    transcriptOnly: false,
    requireFinalBeacon: false,
    transcriptPath: resolve(CIRCUITS_DIR, "ceremony/TRANSCRIPT.md"),
    ptauB2Path: resolve(CIRCUITS_DIR, "ceremony/ptau.b2"),
    r1csPath: resolve(CIRCUITS_DIR, "build/residence.r1cs"),
    ptauPath: resolve(CIRCUITS_DIR, "build/ppot_0080_13.ptau"),
    zkeyPath: resolve(CIRCUITS_DIR, "build/residence_final.zkey"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--transcript-only") out.transcriptOnly = true;
    else if (arg === "--require-beacon") out.requireFinalBeacon = true;
    else if (arg === "--transcript") out.transcriptPath = resolve(argv[++i]);
    else if (arg === "--ptau-b2") out.ptauB2Path = resolve(argv[++i]);
    else if (arg === "--r1cs") out.r1csPath = resolve(argv[++i]);
    else if (arg === "--ptau") out.ptauPath = resolve(argv[++i]);
    else if (arg === "--zkey") out.zkeyPath = resolve(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/verify-ceremony.mjs [--transcript-only] [--require-beacon] [--zkey PATH] [--r1cs PATH] [--ptau PATH] [--transcript PATH]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  try {
    const transcript = parseTranscript(readFileSync(opts.transcriptPath, "utf8"));
    if (opts.transcriptOnly) {
      if (transcript.finalZkeyBlake2bPrefix && existsSync(opts.zkeyPath)) {
        const digest = await blake2bFile(opts.zkeyPath);
        if (!digest.startsWith(transcript.finalZkeyBlake2bPrefix)) {
          throw new Error(
            `zkey BLAKE2b prefix mismatch: transcript lists ${transcript.finalZkeyBlake2bPrefix}, file is ${digest.slice(0, 32)}`,
          );
        }
      }
      console.log(
        `Transcript OK: ${transcript.contributions.length} phase-2 contribution(s)` +
          (transcript.beacon ? `, beacon ledger ${transcript.beacon.ledger}` : ", no final beacon yet"),
      );
    } else {
      const res = await verifyZkeyFull(opts);
      console.log(
        `Ceremony verification OK: ${res.verifiedContributions} transcript contribution(s) verified in zkey (${res.zkeyDigest.slice(0, 32)}…)`,
      );
    }
  } catch (err) {
    console.error(`Ceremony verification FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
