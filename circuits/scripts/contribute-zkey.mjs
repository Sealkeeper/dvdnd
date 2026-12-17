#!/usr/bin/env node
// Applies a single Groth16 Phase-2 contribution using the snarkjs Node API directly.
//
// Entropy is generated in-process via crypto.randomBytes(64) plus optional hidden
// interactive TTY input, and is never passed on command-line arguments, environment
// variables, stdout/stderr, or disk.
//
// Usage:
//   node scripts/contribute-zkey.mjs --in PATH --out PATH --name "Your Name" [--no-prompt] [--json]

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { blake2bFile, formatContributionHashBytes, readFileAsMem } from "./verify-ceremony.mjs";

/** Prompts for optional hidden entropy on an interactive TTY without echoing characters. */
function promptHiddenEntropy() {
  return new Promise((res, rej) => {
    if (!process.stdin.isTTY) {
      res("");
      return;
    }
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let input = "";

    process.stderr.write("Type some random text (optional, hidden), then press Enter: ");
    stdin.setEncoding("utf8");
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      if (stdin.isTTY) stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          rej(new Error("Contribution aborted by user."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          res(input);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          input = input.slice(0, -1);
          continue;
        }
        input += ch;
      }
    };

    stdin.on("data", onData);
  });
}

/**
 * Applies a fresh Phase-2 contribution on top of `prevZkeyPath` and writes the
 * resulting `.zkey` to `outZkeyPath`, using in-memory fastfile descriptors so no
 * unclosed `fs.promises.FileHandle` instances can leak in snarkjs.
 */
export async function contributeZkey({ prevZkeyPath, outZkeyPath, name, extraEntropy = "", logger }) {
  if (!prevZkeyPath || !outZkeyPath || !name) {
    throw new Error("contributeZkey requires prevZkeyPath, outZkeyPath, and name.");
  }

  const snarkjs = await import("snarkjs");
  const osEntropy = randomBytes(64).toString("hex");
  const entropy = `${osEntropy}${extraEntropy}`;

  const prevMem = readFileAsMem(prevZkeyPath);
  const outMem = { type: "mem" };

  const silentLogger = logger ?? {
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: (...args) => process.stderr.write(`${args.join(" ")}\n`),
  };

  let contribBytes;
  try {
    contribBytes = await snarkjs.zKey.contribute(prevMem, outMem, name, entropy, silentLogger);
  } finally {
    await globalThis.curve_bn128?.terminate?.();
  }

  if (!(outMem.data instanceof Uint8Array) || outMem.data.byteLength === 0) {
    throw new Error("snarkjs.zKey.contribute produced an empty zkey buffer.");
  }

  mkdirSync(dirname(outZkeyPath), { recursive: true });
  writeFileSync(outZkeyPath, outMem.data);

  const contributionHash = formatContributionHashBytes(contribBytes);
  const outBlake2b = await blake2bFile(outZkeyPath);

  return {
    outZkeyPath,
    contributionHash,
    outBlake2b,
  };
}

function parseCliArgs(argv) {
  const out = {
    inPath: "",
    outPath: "",
    name: "",
    noPrompt: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--in") out.inPath = resolve(argv[++i]);
    else if (arg === "--out") out.outPath = resolve(argv[++i]);
    else if (arg === "--name") out.name = argv[++i];
    else if (arg === "--no-prompt") out.noPrompt = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/contribute-zkey.mjs --in PATH --out PATH --name NAME [--no-prompt] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!out.inPath || !out.outPath || !out.name) {
    throw new Error("Required options: --in PATH --out PATH --name NAME");
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const extraEntropy = opts.noPrompt ? "" : await promptHiddenEntropy();
    const res = await contributeZkey({
      prevZkeyPath: opts.inPath,
      outZkeyPath: opts.outPath,
      name: opts.name,
      extraEntropy,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else {
      console.log(`Output file:       ${res.outZkeyPath}`);
      console.log(`Output BLAKE2b:    ${res.outBlake2b}`);
      console.log(`Contribution hash: ${res.contributionHash}`);
    }
  } catch (err) {
    console.error(`Contribution FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
