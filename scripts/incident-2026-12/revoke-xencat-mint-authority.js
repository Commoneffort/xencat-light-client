#!/usr/bin/env node
// Dec 2026 incident: PERMANENTLY remove the XENCAT mint authority on X1. IRREVERSIBLE.
// After this no program and no key can ever mint XENCAT on DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb.
//
// Usage: node revoke-xencat-mint-authority.js --keypair <mint-program-upgrade-authority.json> [--rpc URL] [--send]
//   without --send it only simulates.
const { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } = require("@solana/web3.js");
const { createHash } = require("crypto");
const fs = require("fs");

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const RPC = arg("--rpc", "https://rpc.mainnet.x1.xyz");
const SEND = process.argv.includes("--send");
const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(arg("--keypair"), "utf8"))));

const PROGRAM = new PublicKey("8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const MINT_STATE = new PublicKey("CpEv4bdRv8SLT3N8KpaPVcdqdCM9nzahjMYXgDsxdQ1W");
const XENCAT_MINT = new PublicKey("DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const [programData] = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER);

const ix = new TransactionInstruction({
  programId: PROGRAM,
  data: createHash("sha256").update("global:revoke_mint_authority").digest().subarray(0, 8),
  keys: [
    { pubkey: MINT_STATE, isSigner: false, isWritable: false },
    { pubkey: XENCAT_MINT, isSigner: false, isWritable: true },
    { pubkey: authority.publicKey, isSigner: true, isWritable: false },
    { pubkey: PROGRAM, isSigner: false, isWritable: false },
    { pubkey: programData, isSigner: false, isWritable: false },
    { pubkey: TOKEN, isSigner: false, isWritable: false },
  ],
});

const mintInfo = async (c) => (await c.getParsedAccountInfo(XENCAT_MINT)).value.data.parsed.info;

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const before = await mintInfo(conn);
  console.log("before:", { mintAuthority: before.mintAuthority, supply: before.supply });
  const tx = new Transaction().add(ix);
  tx.feePayer = authority.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(authority);
  const sim = await conn.simulateTransaction(tx);
  console.log("simulation:", sim.value.err ? JSON.stringify(sim.value.err) : "ok");
  (sim.value.logs || []).filter((l) => /revoked|Error|Instruction/.test(l)).forEach((l) => console.log("  ", l));
  if (!SEND || sim.value.err) return;
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction(sig, "confirmed");
  console.log("sent:", sig);
  const after = await mintInfo(conn);
  console.log("after:", { mintAuthority: after.mintAuthority, supply: after.supply });
})().catch((e) => { console.error(e); process.exit(1); });
