/**
 * Dec 2026 incident regression suite for the light client signature fix.
 *
 * Runs against a local validator that has:
 *   - the FIXED light client deployed at BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5
 *     with a throwaway upgrade authority (fixtures/test-upgrade-authority.json)
 *   - the REAL mainnet validator-set account cloned in (attacker-controlled, version 3)
 *
 * Every attack below must FAIL; the legitimate flows must SUCCEED.
 * Run with: tests/fix-dec2026/run.sh
 */
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY, sendAndConfirmTransaction, ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import { createHash } from "crypto";
import nacl from "tweetnacl";
import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

const RPC = process.env.TEST_RPC || "http://127.0.0.1:18899";
const PROGRAM_ID = new PublicKey("BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const VALIDATOR_SET = new PublicKey("GPzF2wcsV5PxWTQRNGRPmkTZPiDM1kcFfpiCGeraXnSJ");
const ATTACKER = new PublicKey("3AjKf882UPLWfrzFFpeoBhH3kWGHJifoP8HQWV6WSz3P");
const REAL_V1_3 = [
  "9oa7NAscCZ1kCQFZJng9gfwvDzrEvyWgx4F244PHmHPH",
  "8byEUEZ2sMfP6RPX9VD8JCvCQK3F5FG2LytcR9TkVWag",
  "5NfpgFCwrYzcgJkda9bRJvccycLUo3dvVQsVAK2W43Um",
].map((k) => new PublicKey(k));
const DOMAIN = Buffer.from("XENCAT_X1_BRIDGE_V1");
const XENCAT = 1, DGN = 2;

const conn = new Connection(RPC, "confirmed");
const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
  fs.readFileSync(path.resolve("tests/fix-dec2026/fixtures/test-upgrade-authority.json"), "utf8"))));
const [programData] = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], LOADER);

// ---------------------------------------------------------------- encoding helpers
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();
const disc = (name: string) => sha256(Buffer.from(`global:${name}`)).subarray(0, 8);
const u8 = (n: number) => Buffer.from([n]);
const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const vec = (items: Buffer[]) => Buffer.concat([u32(items.length), ...items]);

type Attest = { validator: PublicKey; signature: Buffer };

// V4 attestation message: bound to the light-client program ID and Solana mainnet's genesis hash
const ATTESTATION_DOMAIN = Buffer.from("XENCAT_X1_BRIDGE_ATTESTATION_V4");
const SOLANA_GENESIS = Buffer.from("45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0", "hex");
function attestMessage(asset: number, version: bigint, nonce: bigint, amount: bigint, user: PublicKey) {
  return sha256(Buffer.concat([ATTESTATION_DOMAIN, PROGRAM_ID.toBuffer(), SOLANA_GENESIS,
    u8(asset), u64(version), u64(nonce), u64(amount), user.toBuffer()]));
}
/** The pre-fix V3 message (no program ID, no genesis), for the "old format is rejected" test. */
function oldAttestMessage(asset: number, version: bigint, nonce: bigint, amount: bigint, user: PublicKey) {
  return sha256(Buffer.concat([DOMAIN, u8(asset), u64(version), u64(nonce), u64(amount), user.toBuffer()]));
}
function updateMessage(version: bigint, validators: PublicKey[], threshold: number) {
  return sha256(Buffer.concat([
    DOMAIN, Buffer.from("VALIDATOR_UPDATE"), PROGRAM_ID.toBuffer(), u64(version),
    u8(validators.length), ...validators.map((v) => v.toBuffer()), u8(threshold),
  ]));
}
const sign = (kp: Keypair, msg: Buffer) => Buffer.from(nacl.sign.detached(msg, kp.secretKey));
const ed25519Ix = (kp: Keypair, msg: Buffer) =>
  Ed25519Program.createInstructionWithPrivateKey({ privateKey: kp.secretKey, message: msg });

/** Ed25519 instruction whose offsets name an explicit instruction index instead of u16::MAX. */
function ed25519IxWithIndex(kp: Keypair, msg: Buffer, ownIndex: number) {
  const ix = ed25519Ix(kp, msg);
  const d = Buffer.from(ix.data);
  for (const at of [4, 8, 14]) d.writeUInt16LE(ownIndex, at); // sig, pubkey, msg instruction indices
  return new TransactionInstruction({ programId: ix.programId, keys: [], data: d });
}

function submitV3Ix(user: PublicKey, asset: number, nonce: bigint, amount: bigint,
                    version: bigint, attests: Attest[], signedUser: PublicKey = user) {
  const [verifiedBurn] = PublicKey.findProgramAddressSync(
    [Buffer.from("verified_burn_v3"), u8(asset), user.toBuffer(), u64(nonce)], PROGRAM_ID);
  const data = Buffer.concat([
    disc("submit_burn_attestation_v3"), u8(asset), u64(nonce),
    u8(asset), u64(nonce), signedUser.toBuffer(), u64(amount), u64(version),
    vec(attests.map((a) => Buffer.concat([a.validator.toBuffer(), a.signature, i64(0)]))),
  ]);
  return {
    verifiedBurn,
    ix: new TransactionInstruction({
      programId: PROGRAM_ID, data, keys: [
        { pubkey: user, isSigner: true, isWritable: true },
        { pubkey: VALIDATOR_SET, isSigner: false, isWritable: false },
        { pubkey: verifiedBurn, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      ],
    }),
  };
}

function updateSetIx(signer: PublicKey, validators: PublicKey[], threshold: number, approvals: Attest[]) {
  const data = Buffer.concat([
    disc("update_validator_set"), vec(validators.map((v) => v.toBuffer())), u8(threshold),
    vec(approvals.map((a) => Buffer.concat([a.validator.toBuffer(), a.signature]))),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data, keys: [
      { pubkey: VALIDATOR_SET, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    ],
  });
}

function resetSetIx(signer: PublicKey, validators: PublicKey[], threshold: number) {
  const data = Buffer.concat([disc("reset_validator_set"), vec(validators.map((v) => v.toBuffer())), u8(threshold)]);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data, keys: [
      { pubkey: VALIDATOR_SET, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: programData, isSigner: false, isWritable: false },
    ],
  });
}

function submitV2Ix(user: PublicKey, nonce: bigint, amount: bigint, version: bigint, attests: Attest[]) {
  const [verifiedBurn] = PublicKey.findProgramAddressSync(
    [Buffer.from("verified_burn_v2"), user.toBuffer(), u64(nonce)], PROGRAM_ID);
  const data = Buffer.concat([
    disc("submit_burn_attestation"), u64(nonce), user.toBuffer(), u64(amount), u64(version),
    vec(attests.map((a) => Buffer.concat([a.validator.toBuffer(), a.signature, i64(0)]))),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data, keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: VALIDATOR_SET, isSigner: false, isWritable: false },
      { pubkey: verifiedBurn, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

// ---------------------------------------------------------------- XENCAT mint program
const MINT_PROGRAM_ID = new PublicKey("8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk");
const MINT_STATE = new PublicKey("CpEv4bdRv8SLT3N8KpaPVcdqdCM9nzahjMYXgDsxdQ1W");
const XENCAT_MINT = new PublicKey("DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb");
const [mintProgramData] = PublicKey.findProgramAddressSync([MINT_PROGRAM_ID.toBuffer()], LOADER);

function mintV3Ix(user: PublicKey, ata: PublicKey, burnNonce: bigint) {
  const [processed] = PublicKey.findProgramAddressSync(
    [Buffer.from("processed_burn_v3"), u8(XENCAT), u64(burnNonce), user.toBuffer()], MINT_PROGRAM_ID);
  const [verifiedBurn] = PublicKey.findProgramAddressSync(
    [Buffer.from("verified_burn_v3"), u8(XENCAT), user.toBuffer(), u64(burnNonce)], PROGRAM_ID);
  return new TransactionInstruction({
    programId: MINT_PROGRAM_ID, data: Buffer.concat([disc("mint_from_burn_v3"), u64(burnNonce), u8(XENCAT)]),
    keys: [
      { pubkey: MINT_STATE, isSigner: false, isWritable: true },
      { pubkey: XENCAT_MINT, isSigner: false, isWritable: true },
      { pubkey: processed, isSigner: false, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: VALIDATOR_SET, isSigner: false, isWritable: false },
      { pubkey: verifiedBurn, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

const [BRIDGE_CONFIG] = PublicKey.findProgramAddressSync([Buffer.from("bridge_config")], MINT_PROGRAM_ID);
type Cfg = { enabled: boolean; minVerifiedAt: bigint; minVersion: bigint; perBurnCap: bigint; totalCap: bigint };
const cfgBytes = (c: Cfg) => Buffer.concat([u8(c.enabled ? 1 : 0), i64(c.minVerifiedAt), u64(c.minVersion), u64(c.perBurnCap), u64(c.totalCap)]);

function configIx(name: "init_bridge_config" | "set_bridge_config", signer: PublicKey, c: Cfg) {
  const keys = [
    { pubkey: BRIDGE_CONFIG, isSigner: false, isWritable: true },
    { pubkey: signer, isSigner: true, isWritable: name === "init_bridge_config" },
    { pubkey: MINT_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: mintProgramData, isSigner: false, isWritable: false },
  ];
  if (name === "init_bridge_config") keys.push({ pubkey: SystemProgram.programId, isSigner: false, isWritable: false });
  return new TransactionInstruction({ programId: MINT_PROGRAM_ID, data: Buffer.concat([disc(name), cfgBytes(c)]), keys });
}

function mintV4Ix(user: PublicKey, ata: PublicKey, burnNonce: bigint, validators: PublicKey[]) {
  const [processed] = PublicKey.findProgramAddressSync(
    [Buffer.from("processed_burn_v3"), u8(XENCAT), u64(burnNonce), user.toBuffer()], MINT_PROGRAM_ID);
  const [legacy] = PublicKey.findProgramAddressSync([Buffer.from("processed_burn"), u64(burnNonce)], MINT_PROGRAM_ID);
  const [verifiedBurn] = PublicKey.findProgramAddressSync(
    [Buffer.from("verified_burn_v3"), u8(XENCAT), user.toBuffer(), u64(burnNonce)], PROGRAM_ID);
  return new TransactionInstruction({
    programId: MINT_PROGRAM_ID, data: Buffer.concat([disc("mint_from_burn_v4"), u64(burnNonce)]),
    keys: [
      { pubkey: MINT_STATE, isSigner: false, isWritable: true },
      { pubkey: BRIDGE_CONFIG, isSigner: false, isWritable: true },
      { pubkey: XENCAT_MINT, isSigner: false, isWritable: true },
      { pubkey: processed, isSigner: false, isWritable: true },
      { pubkey: legacy, isSigner: false, isWritable: false },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: VALIDATOR_SET, isSigner: false, isWritable: false },
      { pubkey: verifiedBurn, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...validators.map((v) => ({ pubkey: v, isSigner: false, isWritable: true })),
    ],
  });
}

function revokeIx(signer: PublicKey) {
  return new TransactionInstruction({
    programId: MINT_PROGRAM_ID, data: disc("revoke_mint_authority"), keys: [
      { pubkey: MINT_STATE, isSigner: false, isWritable: false },
      { pubkey: XENCAT_MINT, isSigner: false, isWritable: true },
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: MINT_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: mintProgramData, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });
}

// ---------------------------------------------------------------- tx helpers
const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 });

async function send(signers: Keypair[], ...ixs: TransactionInstruction[]) {
  return sendAndConfirmTransaction(conn, new Transaction().add(cu, ...ixs), signers, { commitment: "confirmed" });
}

/** Expect the transaction to fail; returns its logs. `expected` must appear in the logs. */
async function expectFail(expected: string, signers: Keypair[], ...ixs: TransactionInstruction[]) {
  try {
    await send(signers, ...ixs);
  } catch (e: any) {
    const logs: string[] = e.logs ?? (typeof e.getLogs === "function" ? await e.getLogs(conn) : []) ?? [];
    const text = logs.join("\n") + "\n" + String(e.message);
    expect(text, `expected failure "${expected}"`).to.include(expected);
    return logs;
  }
  throw new Error(`transaction succeeded but should have failed with ${expected}`);
}

async function readSet() {
  const acc = await conn.getAccountInfo(VALIDATOR_SET);
  const d = acc!.data; let o = 8;
  const version = d.readBigUInt64LE(o); o += 8;
  const n = d.readUInt32LE(o); o += 4;
  const validators: PublicKey[] = [];
  for (let i = 0; i < n; i++) { validators.push(new PublicKey(d.subarray(o, o + 32))); o += 32; }
  return { version, validators, threshold: d[o] };
}

async function funded() {
  const kp = Keypair.generate();
  const sig = await conn.requestAirdrop(kp.publicKey, 10e9);
  await conn.confirmTransaction(sig, "confirmed");
  return kp;
}

// ---------------------------------------------------------------- tests
describe("Dec 2026 fix: real Ed25519 verification in the light client", function () {
  this.timeout(120_000);

  const bridge = Array.from({ length: 5 }, () => Keypair.generate()); // fresh test bridge keys
  let user: Keypair, outsider: Keypair;
  let version: bigint;
  let nonce = 500_000n;
  let legitNonce = 0n;
  const amount = 1_000_000n; // 1 XENCAT

  before(async () => {
    user = await funded();
    outsider = await funded();
    const drop = await conn.requestAirdrop(authority.publicKey, 1e9);
    await conn.confirmTransaction(drop, "confirmed");
    const s = await readSet();
    expect(s.version).to.equal(3n);
    expect(s.validators.map((v) => v.toBase58())).to.deep.equal([ATTACKER.toBase58()]);
    version = s.version;
  });

  describe("against the live attacker-controlled set (version 3)", () => {
    it("rejects the exact Dec 19 attack: zero signatures", async () => {
      const { ix } = submitV3Ix(user.publicKey, XENCAT, 1_000_004n, amount, version,
        [{ validator: ATTACKER, signature: Buffer.alloc(64) }]);
      await expectFail("UntrustedValidatorSet", [user], ix);
    });

    it("rejects REAL signatures from the attacker's set (versions <= 3 are untrusted)", async () => {
      // Stand-in for the attacker's key: the gate is on the set version, before any signature check.
      const k = Keypair.generate();
      const msg = attestMessage(XENCAT, version, 1_000_005n, amount, user.publicKey);
      const { ix } = submitV3Ix(user.publicKey, XENCAT, 1_000_005n, amount, version,
        [{ validator: ATTACKER, signature: sign(k, msg) }]);
      await expectFail("UntrustedValidatorSet", [user], ed25519Ix(k, msg), ix);
    });

    it("rejects forging a validator-set update with zero signatures", async () => {
      await expectFail("UntrustedValidatorSet", [user],
        updateSetIx(user.publicKey, REAL_V1_3, 2, [{ validator: ATTACKER, signature: Buffer.alloc(64) }]));
    });

    it("rejects re-initializing a validator set (would start at version 1)", async () => {
      // Fails at account creation (the PDA exists); the handler is also disabled as a second guard.
      const data = Buffer.concat([disc("initialize_validator_set"), u8(1)]);
      await expectFail("already in use", [user], new TransactionInstruction({
        programId: PROGRAM_ID, data, keys: [
          { pubkey: user.publicKey, isSigner: true, isWritable: true },
          { pubkey: VALIDATOR_SET, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
      }));
    });

    it("rejects reset_validator_set from anyone but the upgrade authority", async () => {
      await expectFail("UnauthorizedUpgradeAuthority", [outsider],
        resetSetIx(outsider.publicKey, bridge.map((k) => k.publicKey), 3));
    });

    it("rejects a reset that would install a 1-validator set", async () => {
      await expectFail("InsufficientValidators", [authority], resetSetIx(authority.publicKey, [bridge[0].publicKey], 1));
    });

    it("rejects a reset with a minority threshold", async () => {
      await expectFail("InvalidThreshold", [authority], resetSetIx(authority.publicKey, bridge.map((k) => k.publicKey), 2));
    });

    it("lets the upgrade authority reset to fresh bridge keys; version moves forward to 4", async () => {
      await send([authority], resetSetIx(authority.publicKey, bridge.map((k) => k.publicKey), 3));
      const s = await readSet();
      expect(s.version).to.equal(4n);
      expect(s.threshold).to.equal(3);
      expect(s.validators.map((v) => v.toBase58())).to.deep.equal(bridge.map((k) => k.publicKey.toBase58()));
      version = s.version;
    });
  });

  describe("attestations against the new set", () => {
    const realAttests = (msg: Buffer, keys: Keypair[]) => ({
      ed: keys.map((k) => ed25519Ix(k, msg)),
      att: keys.map((k) => ({ validator: k.publicKey, signature: sign(k, msg) })),
    });

    it("accepts 3 real signatures and records the verified burn", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      const { ix, verifiedBurn } = submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att);
      await send([user], ...ed, ix);
      const acc = await conn.getAccountInfo(verifiedBurn);
      expect(acc, "verified burn PDA").to.not.equal(null);
      expect(acc!.data.readBigUInt64LE(8 + 1 + 8 + 32)).to.equal(amount);
      legitNonce = nonce;
    });

    it("XENCAT mint program refuses to mint even a correctly verified burn (halted)", async () => {
      // The test mint state is patched to version 4 so the version pin cannot mask the halt.
      const ata = getAssociatedTokenAddressSync(XENCAT_MINT, user.publicKey);
      await send([user], createAssociatedTokenAccountIdempotentInstruction(user.publicKey, ata, user.publicKey, XENCAT_MINT));
      const before = (await conn.getTokenSupply(XENCAT_MINT)).value.amount;
      await expectFail("BridgeHalted", [user], mintV3Ix(user.publicKey, ata, legitNonce));
      expect((await conn.getTokenSupply(XENCAT_MINT)).value.amount).to.equal(before);
    });

    it("rejects real signatures over the OLD unbound message format (audit M1)", async () => {
      nonce++;
      const msg = oldAttestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await expectFail("SignatureNotVerified", [user], ...ed, submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att).ix);
    });

    // ---------------- guarded mint path (V4) ----------------
    const verifiedFor = async (n: bigint, amt: bigint) => {
      const msg = attestMessage(XENCAT, version, n, amt, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await send([user], ...ed, submitV3Ix(user.publicKey, XENCAT, n, amt, version, att).ix);
    };
    const ataOf = () => getAssociatedTokenAddressSync(XENCAT_MINT, user.publicKey);
    const bal = async () => BigInt((await conn.getTokenAccountBalance(ataOf())).value.amount);
    const vals = () => bridge.map((k) => k.publicKey);
    const T0 = BigInt(Math.floor(Date.now() / 1000) - 3600);
    const cfg = (o: Partial<Cfg>): Cfg => ({ enabled: false, minVerifiedAt: T0, minVersion: 4n, perBurnCap: amount, totalCap: amount * 3n, ...o });

    it("V4: nothing can mint before the bridge config exists", async () => {
      await expectFail("AccountNotInitialized", [user], mintV4Ix(user.publicKey, ataOf(), legitNonce, vals()));
    });

    it("V4: only the upgrade authority can create the config", async () => {
      await expectFail("UnauthorizedUpgradeAuthority", [outsider], configIx("init_bridge_config", outsider.publicKey, cfg({})));
    });

    it("V4: config is created DISABLED even if asked to enable, and minting stays halted", async () => {
      await send([authority], configIx("init_bridge_config", authority.publicKey, cfg({ enabled: true })));
      const d = (await conn.getAccountInfo(BRIDGE_CONFIG))!.data;
      expect(d[8]).to.equal(0);
      await expectFail("BridgeHalted", [user], mintV4Ix(user.publicKey, ataOf(), legitNonce, vals()));
    });

    it("V4: only the upgrade authority can enable minting", async () => {
      await expectFail("UnauthorizedUpgradeAuthority", [outsider], configIx("set_bridge_config", outsider.publicKey, cfg({ enabled: true })));
    });

    it("V4: enforces the per-burn cap", async () => {
      await send([authority], configIx("set_bridge_config", authority.publicKey, cfg({ enabled: true, perBurnCap: amount - 1n })));
      await expectFail("AmountExceedsCap", [user], mintV4Ix(user.publicKey, ataOf(), legitNonce, vals()));
    });

    it("V4: mints a genuine, post-cutoff verified burn exactly once and pays the validators", async () => {
      await send([authority], configIx("set_bridge_config", authority.publicKey, cfg({ enabled: true, totalCap: amount })));
      const before = await bal();
      const feeBefore = await conn.getBalance(bridge[0].publicKey);
      await send([user], mintV4Ix(user.publicKey, ataOf(), legitNonce, vals()));
      expect((await bal()) - before).to.equal(amount);
      expect((await conn.getBalance(bridge[0].publicKey)) - feeBefore).to.equal(10_000_000);
      await expectFail("already in use", [user], mintV4Ix(user.publicKey, ataOf(), legitNonce, vals()));
    });

    it("V4: enforces the total cap", async () => {
      nonce++; await verifiedFor(nonce, amount);
      await expectFail("TotalCapExceeded", [user], mintV4Ix(user.publicKey, ataOf(), nonce, vals()));
    });

    it("V4: refuses a burn already minted through the legacy V2 path (audit H2, real mainnet record for nonce 1)", async () => {
      await send([authority], configIx("set_bridge_config", authority.publicKey, cfg({ enabled: true, totalCap: amount * 3n })));
      await verifiedFor(1n, amount);
      await expectFail("AlreadyMintedViaLegacyPath", [user], mintV4Ix(user.publicKey, ataOf(), 1n, vals()));
    });

    it("V4: refuses validator fee accounts that are not the validator set", async () => {
      nonce++; await verifiedFor(nonce, amount);
      const wrong = [Keypair.generate().publicKey, ...vals().slice(1)];
      await expectFail("InvalidValidatorAccount", [user], mintV4Ix(user.publicKey, ataOf(), nonce, wrong));
    });

    it("V4: refuses verified burns recorded before the cutoff (audit H1), and the cutoff cannot move back", async () => {
      const future = BigInt(Math.floor(Date.now() / 1000) + 10 * 365 * 86400);
      await send([authority], configIx("set_bridge_config", authority.publicKey, cfg({ enabled: true, totalCap: amount * 3n, minVerifiedAt: future })));
      await expectFail("StaleVerifiedBurn", [user], mintV4Ix(user.publicKey, ataOf(), nonce, vals()));
      await expectFail("InvalidBridgeConfig", [authority], configIx("set_bridge_config", authority.publicKey, cfg({ enabled: true, totalCap: amount * 3n, minVerifiedAt: T0 })));
    });

    it("rejects zero signatures under 3 real validator keys (the attack against an honest set)", async () => {
      nonce++;
      const att = bridge.slice(0, 3).map((k) => ({ validator: k.publicKey, signature: Buffer.alloc(64) }));
      await expectFail("SignatureNotVerified", [user], submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att).ix);
    });

    it("rejects real signatures over a different amount", async () => {
      nonce++;
      const signedFor = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(signedFor, bridge.slice(0, 3));
      await expectFail("SignatureNotVerified", [user], ...ed,
        submitV3Ix(user.publicKey, XENCAT, nonce, amount * 1000n, version, att).ix);
    });

    it("rejects real signatures for the old version (replay across set versions)", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version - 1n, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await expectFail("InvalidValidatorSetVersion", [user], ...ed,
        submitV3Ix(user.publicKey, XENCAT, nonce, amount, version - 1n, att).ix);
    });

    it("rejects an Ed25519 instruction whose offsets name an instruction index (redirect)", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const att = bridge.slice(0, 3).map((k) => ({ validator: k.publicKey, signature: sign(k, msg) }));
      // index 0 is the compute-budget ix, so the ed25519 ixs are at 1, 2, 3
      const ed = bridge.slice(0, 3).map((k, i) => ed25519IxWithIndex(k, msg, i + 1));
      await expectFail("Ed25519OffsetRedirect", [user], ...ed,
        submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att).ix);
    });

    it("rejects someone else submitting a user's valid attestation (front-running)", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await expectFail("AttestationUserMismatch", [outsider], ...ed,
        submitV3Ix(outsider.publicKey, XENCAT, nonce, amount, version, att, user.publicKey).ix);
    });

    it("rejects DGN (asset 2) even with valid signatures", async () => {
      nonce++;
      const msg = attestMessage(DGN, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await expectFail("AssetDisabled", [user], ...ed, submitV3Ix(user.publicKey, DGN, nonce, amount, version, att).ix);
    });

    it("rejects amounts above the 1B XENCAT supply even with valid signatures", async () => {
      nonce++;
      const big = 10_000_000_000_000_000_000n; // the Dec 19 10T mint
      const msg = attestMessage(XENCAT, version, nonce, big, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 3));
      await expectFail("AmountOutOfRange", [user], ...ed, submitV3Ix(user.publicKey, XENCAT, nonce, big, version, att).ix);
    });

    it("rejects only 2 of 3 required signatures", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, bridge.slice(0, 2));
      await expectFail("InsufficientAttestations", [user], ...ed,
        submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att).ix);
    });

    it("rejects one validator's signature counted three times", async () => {
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const one = { validator: bridge[0].publicKey, signature: sign(bridge[0], msg) };
      await expectFail("DuplicateValidator", [user], ed25519Ix(bridge[0], msg),
        submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, [one, one, one]).ix);
    });

    it("rejects a real signature from a key outside the set", async () => {
      nonce++;
      const stranger = Keypair.generate();
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      const { ed, att } = realAttests(msg, [bridge[0], bridge[1], stranger]);
      await expectFail("UnknownValidator", [user], ...ed, submitV3Ix(user.publicKey, XENCAT, nonce, amount, version, att).ix);
    });

    it("rejects the disabled V2 attestation path", async () => {
      nonce++;
      await expectFail("InstructionDisabled", [user],
        submitV2Ix(user.publicKey, nonce, amount, version, [{ validator: bridge[0].publicKey, signature: Buffer.alloc(64) }]));
    });
  });

  describe("validator-set governance against the new set", () => {
    it("rejects an update signed by only 2 of 5", async () => {
      const next = bridge.map((k) => k.publicKey).reverse();
      const msg = updateMessage(version, next, 3);
      await expectFail("InsufficientSignatures", [user],
        ...bridge.slice(0, 2).map((k) => ed25519Ix(k, msg)),
        updateSetIx(user.publicKey, next, 3, bridge.slice(0, 2).map((k) => ({ validator: k.publicKey, signature: sign(k, msg) }))));
    });

    it("accepts an update with 3 real signatures; version moves to 5", async () => {
      const next = bridge.map((k) => k.publicKey).reverse();
      const msg = updateMessage(version, next, 3);
      await send([user],
        ...bridge.slice(0, 3).map((k) => ed25519Ix(k, msg)),
        updateSetIx(user.publicKey, next, 3, bridge.slice(0, 3).map((k) => ({ validator: k.publicKey, signature: sign(k, msg) }))));
      const s = await readSet();
      expect(s.version).to.equal(5n);
      version = s.version;
    });

    it("rejects replaying the same update signatures after the version moved", async () => {
      const next = bridge.map((k) => k.publicKey).reverse();
      const oldMsg = updateMessage(version - 1n, next, 3);
      await expectFail("SignatureNotVerified", [user],
        ...bridge.slice(0, 3).map((k) => ed25519Ix(k, oldMsg)),
        updateSetIx(user.publicKey, next, 3, bridge.slice(0, 3).map((k) => ({ validator: k.publicKey, signature: sign(k, oldMsg) }))));
    });
  });

  describe("mainnet plan: lock governance, then freeze XENCAT for good", () => {
    it("mainnet plan: reset to 3 keyless addresses (nobody can sign), version still only moves forward", async () => {
      const halted = [0, 1, 2].map((i) => PublicKey.findProgramAddressSync(
        [Buffer.from("bridge_halted_validator"), u8(i)], PROGRAM_ID)[0]);
      halted.forEach((k) => expect(PublicKey.isOnCurve(k.toBytes())).to.equal(false));
      const v0 = (await readSet()).version;
      await send([authority], resetSetIx(authority.publicKey, halted, 2));
      const s = await readSet();
      expect(s.version).to.equal(v0 + 1n);
      expect(s.validators.map((v) => v.toBase58())).to.deep.equal(halted.map((k) => k.toBase58()));
      version = s.version;
      // old bridge keys can no longer attest
      nonce++;
      const msg = attestMessage(XENCAT, version, nonce, amount, user.publicKey);
      await expectFail("UnknownValidator", [user], ...bridge.slice(0, 3).map((k) => ed25519Ix(k, msg)),
        submitV3Ix(user.publicKey, XENCAT, nonce, amount, version,
          bridge.slice(0, 3).map((k) => ({ validator: k.publicKey, signature: sign(k, msg) }))).ix);
    });

    it("rejects revoke_mint_authority from anyone but the mint program's upgrade authority", async () => {
      await expectFail("UnauthorizedUpgradeAuthority", [outsider], revokeIx(outsider.publicKey));
    });

    it("revoke_mint_authority sets the XENCAT mint authority to none (irreversible)", async () => {
      await send([authority], revokeIx(authority.publicKey));
      const info: any = (await conn.getParsedAccountInfo(XENCAT_MINT)).value!.data;
      expect(info.parsed.info.mintAuthority).to.equal(null);
    });
  });
});
