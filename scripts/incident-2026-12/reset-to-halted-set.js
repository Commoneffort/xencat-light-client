#!/usr/bin/env node
// Dec 2026 incident: replace the attacker-controlled validator set with 3 keyless addresses.
//
// The addresses are program-derived (off the ed25519 curve), so NO private key exists for
// them: nobody, including us, can sign attestations or approve updates. The bridge stays
// locked until the upgrade authority calls reset_validator_set again with real bridge keys.
//
// Usage: node reset-to-halted-set.js --keypair <upgrade-authority.json> [--rpc URL] [--send]
//   without --send it only simulates.
const { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } = require("@solana/web3.js");
const { createHash } = require("crypto");
const fs = require("fs");

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const RPC = arg("--rpc", "https://rpc.mainnet.x1.xyz");
const SEND = process.argv.includes("--send");
const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(arg("--keypair"), "utf8"))));

const PROGRAM_ID = new PublicKey("BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const VALIDATOR_SET = new PublicKey("GPzF2wcsV5PxWTQRNGRPmkTZPiDM1kcFfpiCGeraXnSJ");
const [programData] = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER);

const halted = [0, 1, 2].map((i) =>
  PublicKey.findProgramAddressSync([Buffer.from("bridge_halted_validator"), Buffer.from([i])], PROGRAM_ID)[0]);
for (const k of halted) if (PublicKey.isOnCurve(k.toBytes())) throw new Error(`${k} is on curve`);

const disc = createHash("sha256").update("global:reset_validator_set").digest().subarray(0, 8);
const len = Buffer.alloc(4); len.writeUInt32LE(halted.length);
const data = Buffer.concat([disc, len, ...halted.map((k) => k.toBuffer()), Buffer.from([2])]);

const ix = new TransactionInstruction({
  programId: PROGRAM_ID, data, keys: [
    { pubkey: VALIDATOR_SET, isSigner: false, isWritable: true },
    { pubkey: authority.publicKey, isSigner: true, isWritable: false },
    { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: programData, isSigner: false, isWritable: false },
  ],
});

async function readSet(conn) {
  const d = (await conn.getAccountInfo(VALIDATOR_SET)).data; let o = 8;
  const version = d.readBigUInt64LE(o); o += 8; const n = d.readUInt32LE(o); o += 4;
  const v = []; for (let i = 0; i < n; i++) { v.push(new PublicKey(d.subarray(o, o + 32)).toBase58()); o += 32; }
  return { version: version.toString(), threshold: d[o], validators: v };
}

(async () => {
  const conn = new Connection(RPC, "confirmed");
  console.log("authority:", authority.publicKey.toBase58());
  console.log("halted set:", halted.map((k) => k.toBase58()));
  console.log("before:", await readSet(conn));
  const tx = new Transaction().add(ix);
  tx.feePayer = authority.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(authority);
  const sim = await conn.simulateTransaction(tx);
  console.log("simulation:", sim.value.err ? JSON.stringify(sim.value.err) : "ok");
  (sim.value.logs || []).filter((l) => /Version|Validators|Threshold|Error|reset/i.test(l)).forEach((l) => console.log("  ", l));
  if (!SEND || sim.value.err) return;
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction(sig, "confirmed");
  console.log("sent:", sig);
  console.log("after:", await readSet(conn));
})().catch((e) => { console.error(e); process.exit(1); });
