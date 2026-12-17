#!/usr/bin/env node
// Verifies the residence.circom phase-2 trusted setup transcript and .zkey chain.
//
// Usage:
//   node scripts/verify-ceremony.mjs --transcript-only
//   node scripts/verify-ceremony.mjs --zkey ceremony/residence_0002.zkey --r1cs build/residence.r1cs --ptau build/ppot_0080_13.ptau
//   node scripts/verify-ceremony.mjs --require-beacon --zkey build/residence_final.zkey --r1cs build/residence.r1cs --ptau build/ppot_0080_13.ptau

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CIRCUITS_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

/**
 * Loads a binary file synchronously into a fastfile-compatible in-memory descriptor.
 * Passing `{ type: "mem" }` to snarkjs avoids opening `fs.promises.FileHandle` instances
 * inside snarkjs/fastfile (snarkjs@0.7.6 leaves `fdPTau` unclosed in `sameRatioH()` and
 * early-return branches, which throws an unclosed-FileHandle error on GC in Node 26).
 */
export function readFileAsMem(filePath) {
  const buf = readFileSync(filePath);
  return {
    type: "mem",
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
  };
}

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

/** Formats a 64-byte Uint8Array returned by `snarkjs.zKey.contribute` into 16 x 8-hex groups. */
export function formatContributionHashBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 64) {
    throw new Error(`Expected 64-byte Uint8Array contribution hash, got ${bytes?.length ?? typeof bytes}`);
  }
  return normalizeContributionHash(Buffer.from(bytes).toString("hex"));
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

  const beacons = [];
  const beaconRe = /Stellar mainnet ledger \*\*(\d+)\*\*[\s\S]{0,400}?Its hash `([0-9a-f]{64})`/gi;
  for (const match of markdown.matchAll(beaconRe)) {
    beacons.push({
      ledger: Number.parseInt(match[1], 10),
      hash: match[2].toLowerCase(),
    });
  }
  const beacon = beacons.length > 0 ? beacons[beacons.length - 1] : null;

  const resultMatch = markdown.match(/`build\/residence_final\.zkey` blake2b `([0-9a-f]{32,128})(?:…|\.\.\.)?`/i);
  const finalZkeyBlake2bPrefix = resultMatch ? resultMatch[1].toLowerCase() : null;

  const r1csMatch = markdown.match(/r1cs blake2b `([0-9a-f]{32,128})(?:…|\.\.\.)?`/i);
  const r1csBlake2bPrefix = r1csMatch ? r1csMatch[1].toLowerCase() : null;

  return { contributions, beacons, beacon, finalZkeyBlake2bPrefix, r1csBlake2bPrefix };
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

/**
 * Extracts all zkey chain entries (both human contributions and type==1 beacon entries)
 * reported by `snarkjs zkey verify` or `snarkjs zkey contribute`, normalized in ascending
 * chain order (#1..#N).
 */
export function extractSnarkjsEntries(logText) {
  const lines = logText.split(/\r?\n/);
  const entries = [];
  const indexedHeaderRe = /^\s*(?:\[[^\]]+\]\s*)?(?:snarkJS:\s*)?contribution\s+#(\d+)(?:\s+([^:]*))?:/i;
  const beaconGenRe = /Beacon generator:\s*([0-9a-f]{64})/i;
  const beaconIterRe = /Beacon iterations Exp:\s*(\d+)/i;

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
      let beaconHash = null;
      let beaconIterationsExp = null;
      let scanEnd = lastLine;
      for (let k = lastLine + 1; k < lines.length; k++) {
        const line = lines[k];
        if (
          /^\s*-{3,}\s*$/.test(line) ||
          indexedHeaderRe.test(line) ||
          /Contribution Hash/i.test(line) ||
          /ZKey Ok!/i.test(line)
        ) {
          break;
        }
        const genMatch = line.match(beaconGenRe);
        if (genMatch) {
          beaconHash = genMatch[1].toLowerCase();
          scanEnd = k;
          continue;
        }
        const iterMatch = line.match(beaconIterRe);
        if (iterMatch) {
          beaconIterationsExp = Number.parseInt(iterMatch[1], 10);
          scanEnd = k;
        }
      }

      entries.push({
        index: indexedMatch ? Number.parseInt(indexedMatch[1], 10) : null,
        name: indexedMatch?.[2] ? indexedMatch[2].trim() : "",
        hash: normalizeContributionHash(hexParts.slice(0, 16).join(" ")),
        isBeacon: beaconHash !== null,
        beaconHash,
        beaconIterationsExp,
      });
      i = scanEnd;
    }
  }

  // snarkjs.zKey.verifyFromR1cs prints entries in reverse order (#N down to #1);
  // normalize to ascending order (#1..#N) when explicit indices are present.
  if (entries.length > 1 && entries.every((entry) => entry.index !== null)) {
    entries.sort((a, b) => a.index - b.index);
  }
  return entries;
}

/**
 * Extracts non-beacon 64-byte human contribution hashes in ascending order.
 * Beacon entries (`Beacon generator:`) are excluded so hashes align 1:1 with
 * the `## Phase 2` table in TRANSCRIPT.md.
 */
export function extractSnarkjsContributionHashes(logText) {
  return extractSnarkjsEntries(logText)
    .filter((entry) => !entry.isBeacon)
    .map((entry) => entry.hash);
}

/**
 * Checks that a `snarkjs zkey verify` log passed (`ZKey Ok!`), every non-beacon
 * contribution matches `TRANSCRIPT.md` in order (explicitly handling prior-round
 * beacon entries), and every beacon entry matches a beacon declared in `TRANSCRIPT.md`.
 * When `requireFinalBeacon` is true, also requires the final entry in the zkey to be
 * the latest declared closing beacon.
 */
export function verifyTranscriptAgainstLog(transcript, verifyLog, { requireFinalBeacon = false } = {}) {
  if (!/ZKey Ok!/i.test(verifyLog)) {
    throw new Error("snarkjs zkey verify did not report 'ZKey Ok!'.");
  }

  const entries = extractSnarkjsEntries(verifyLog);
  const humanEntries = entries.filter((entry) => !entry.isBeacon);
  const beaconEntries = entries.filter((entry) => entry.isBeacon);

  if (humanEntries.length !== transcript.contributions.length) {
    throw new Error(
      `zkey contains ${humanEntries.length} non-beacon contribution(s), but TRANSCRIPT.md lists ${transcript.contributions.length}.`,
    );
  }

  for (let i = 0; i < transcript.contributions.length; i++) {
    const expected = transcript.contributions[i];
    const actual = humanEntries[i];
    if (actual.hash !== expected.hash) {
      throw new Error(
        `Contribution #${expected.index} (${expected.contributor}) hash mismatch.\n  transcript: ${expected.hash}\n  zkey:       ${actual.hash}`,
      );
    }
  }

  const declaredBeacons = Array.isArray(transcript.beacons)
    ? transcript.beacons
    : transcript.beacon
      ? [transcript.beacon]
      : [];

  if (beaconEntries.length > declaredBeacons.length) {
    throw new Error(
      `zkey contains ${beaconEntries.length} beacon entry(ies), more than the ${declaredBeacons.length} declared in TRANSCRIPT.md.`,
    );
  }

  for (let i = 0; i < beaconEntries.length; i++) {
    const actualBeacon = beaconEntries[i];
    const expectedBeacon = declaredBeacons[i];
    if (actualBeacon.beaconHash !== expectedBeacon.hash) {
      throw new Error(
        `Beacon #${i + 1} (ledger ${expectedBeacon.ledger}) hash mismatch.\n  transcript: ${expectedBeacon.hash}\n  zkey:       ${actualBeacon.beaconHash}`,
      );
    }
  }

  if (requireFinalBeacon) {
    if (declaredBeacons.length === 0) {
      throw new Error("requireFinalBeacon was set, but TRANSCRIPT.md declares no beacon.");
    }
    const lastEntry = entries[entries.length - 1];
    const expectedFinalBeacon = declaredBeacons[declaredBeacons.length - 1];
    if (!lastEntry || !lastEntry.isBeacon || lastEntry.beaconHash !== expectedFinalBeacon.hash) {
      throw new Error(
        `Transcript declares closing beacon ledger ${expectedFinalBeacon.ledger} (${expectedFinalBeacon.hash}), but the final zkey entry is not that beacon.`,
      );
    }
  }

  return {
    verifiedContributions: humanEntries.length,
    verifiedBeacons: beaconEntries.length,
    totalEntriesInZkey: entries.length,
  };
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
      throw new Error(
        `R1CS BLAKE2b mismatch: expected prefix ${transcript.r1csBlake2bPrefix}, got ${actualR1cs.slice(0, 32)}`,
      );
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

  const r1csMem = readFileAsMem(r1csPath);
  const ptauMem = readFileAsMem(ptauPath);
  const zkeyMem = readFileAsMem(zkeyPath);

  try {
    const ok = await snarkjs.zKey.verifyFromR1cs(r1csMem, ptauMem, zkeyMem, logger);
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
      if (
        transcript.finalZkeyBlake2bPrefix &&
        basename(opts.zkeyPath) === "residence_final.zkey" &&
        existsSync(opts.zkeyPath)
      ) {
        const digest = await blake2bFile(opts.zkeyPath);
        if (!digest.startsWith(transcript.finalZkeyBlake2bPrefix)) {
          throw new Error(
            `zkey BLAKE2b prefix mismatch: transcript lists ${transcript.finalZkeyBlake2bPrefix}, file is ${digest.slice(0, 32)}`,
          );
        }
      }
      console.log(
        `Transcript OK: ${transcript.contributions.length} phase-2 contribution(s)` +
          (transcript.beacon ? `, latest beacon ledger ${transcript.beacon.ledger}` : ", no beacon yet"),
      );
    } else {
      const res = await verifyZkeyFull(opts);
      console.log(
        `Ceremony verification OK: ${res.verifiedContributions} transcript contribution(s) and ${res.verifiedBeacons} beacon(s) verified in zkey (${res.zkeyDigest.slice(0, 32)}…)`,
      );
    }
  } catch (err) {
    console.error(`Ceremony verification FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
