/**
 * XENCAT bridge attestation: decide whether a Solana burn may be signed.
 *
 * Rewritten after the Dec 2026 security audit. Fixes:
 *  C3  the burn's token is read from the instruction that CREATED the burn record
 *      (oldest successful transaction), never from the record's latest transaction
 *  C2  the creating instruction must be BurnXencat on the burn program with the XENCAT mint,
 *      because the immutable burn program itself accepts any token
 *  M3  everything is read at `finalized` commitment from several RPCs that must agree
 *  L3  all amounts and nonces are BigInt (no float or 2^53 limits)
 *  M1  the signed message binds the light-client program ID and Solana's genesis hash
 */
import { Connection, PublicKey, ParsedTransactionWithMeta, PartiallyDecodedInstruction, ParsedInstruction } from '@solana/web3.js';
import { createHash } from 'crypto';
import bs58 from 'bs58';

export const BURN_PROGRAM = new PublicKey('2ktujS2t9SRXE9cA4UVQJyDFH9genNR4GngfmGffjKkp');
export const XENCAT_MINT_SOLANA = new PublicKey('7UN8WkBumTUCofVPXCPjNWQ6msQhzrg9tFQRP48Nmw5V');
export const SOLANA_MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const LIGHT_CLIENT = new PublicKey('BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5');
export const XENCAT_MINT_PROGRAM_X1 = new PublicKey('8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk');
export const ATTESTATION_DOMAIN = 'XENCAT_X1_BRIDGE_ATTESTATION_V4';
export const ASSET_XENCAT = 1;
/** Light-client versions at or below 3 were written by the attacker; never sign for them. */
export const FIRST_TRUSTED_VERSION = 4n;

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const discriminator = (kind: 'global' | 'account', name: string) => sha256(Buffer.from(`${kind}:${name}`)).subarray(0, 8);
const BURN_IX_DISC = discriminator('global', 'burn_xencat');
const BURN_RECORD_DISC = discriminator('account', 'BurnRecord');
const VALIDATOR_SET_DISC = discriminator('account', 'X1ValidatorSet');

export const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };

export class Rejected extends Error {
  constructor(public code: string, message: string) { super(message); }
}
const reject = (code: string, message: string): never => { throw new Rejected(code, message); };

export interface VerifiedSolanaBurn { nonce: bigint; user: PublicKey; amount: bigint; creatingTx: string; slot: number; }

export function burnRecordPda(nonce: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('burn_record'), u64le(nonce)], BURN_PROGRAM)[0];
}

/** The exact 32 bytes validators sign; must match `create_attestation_message_v3` in the light client. */
export function attestationMessage(nonce: bigint, user: PublicKey, amount: bigint, validatorSetVersion: bigint): Buffer {
  return sha256(Buffer.concat([
    Buffer.from(ATTESTATION_DOMAIN),
    LIGHT_CLIENT.toBuffer(),
    Buffer.from(bs58.decode(SOLANA_MAINNET_GENESIS)),
    Buffer.from([ASSET_XENCAT]),
    u64le(validatorSetVersion),
    u64le(nonce),
    u64le(amount),
    user.toBuffer(),
  ]));
}

/** Refuse to run against anything but Solana mainnet (e.g. a devnet RPC by mistake). */
export async function assertSolanaMainnet(conn: Connection): Promise<void> {
  const g = await conn.getGenesisHash();
  if (g !== SOLANA_MAINNET_GENESIS) reject('WRONG_CHAIN', `RPC ${conn.rpcEndpoint} is not Solana mainnet (genesis ${g})`);
}

function readBurnRecord(data: Buffer, nonce: bigint) {
  if (data.length < 8 + 32 + 8 + 8 + 8 + 32 + 1) reject('BAD_RECORD', 'burn record too small');
  if (!data.subarray(0, 8).equals(BURN_RECORD_DISC)) reject('BAD_RECORD', 'not a BurnRecord account');
  const user = new PublicKey(data.subarray(8, 40));
  const amount = data.readBigUInt64LE(40);
  const recordNonce = data.readBigUInt64LE(48);
  if (recordNonce !== nonce) reject('BAD_RECORD', `record nonce ${recordNonce} != ${nonce}`);
  return { user, amount };
}

/** Oldest SUCCESSFUL transaction that touched the record = the one that created it. */
async function creatingSignature(conn: Connection, pda: PublicKey): Promise<string> {
  let before: string | undefined; let oldestOk: string | undefined;
  for (let page = 0; page < 50; page++) {
    const sigs = await conn.getSignaturesForAddress(pda, { limit: 1000, before }, 'finalized');
    for (const s of sigs) if (!s.err) oldestOk = s.signature; // list is newest-first; keep overwriting
    if (sigs.length < 1000) break;
    before = sigs[sigs.length - 1].signature;
  }
  return oldestOk ?? reject('NO_CREATING_TX', 'no successful transaction found for the burn record');
}

type AnyIx = ParsedInstruction | PartiallyDecodedInstruction;

/** Find the BurnXencat instruction (top-level or CPI) that created `pda`, and check it. */
function checkCreatingInstruction(tx: ParsedTransactionWithMeta, pda: PublicKey, user: PublicKey, amount: bigint) {
  if (!tx.meta || tx.meta.err) reject('TX_FAILED', 'creating transaction did not succeed');
  const all: AnyIx[] = [
    ...tx.transaction.message.instructions,
    ...((tx.meta!.innerInstructions ?? []).flatMap(i => i.instructions) as AnyIx[]),
  ];
  const burnCalls = all.filter((ix): ix is PartiallyDecodedInstruction =>
    'data' in ix && ix.programId.equals(BURN_PROGRAM) && Buffer.from(bs58.decode(ix.data)).subarray(0, 8).equals(BURN_IX_DISC)
    && ix.accounts.length >= 4 && ix.accounts[2].equals(pda));
  if (burnCalls.length !== 1) reject('NO_BURN_IX', `expected exactly one BurnXencat creating this record, found ${burnCalls.length}`);
  const ix = burnCalls[0];
  // BurnXencat accounts: [user, global_state, burn_record, xencat_mint, user_token_account, token_program, system_program]
  if (!ix.accounts[0].equals(user)) reject('USER_MISMATCH', 'creating instruction signer differs from record user');
  if (!ix.accounts[3].equals(XENCAT_MINT_SOLANA)) reject('NOT_XENCAT', `burned token is ${ix.accounts[3].toBase58()}, not XENCAT`);
  const ixAmount = Buffer.from(bs58.decode(ix.data)).readBigUInt64LE(8);
  if (ixAmount !== amount) reject('AMOUNT_MISMATCH', `instruction amount ${ixAmount} != record amount ${amount}`);
  // And the token program really burned that much XENCAT from that user in the same transaction.
  const tokenBurns = all.filter((i): i is ParsedInstruction => 'parsed' in i && i.program === 'spl-token'
    && /^burn(Checked)?$/.test(i.parsed?.type) && i.parsed.info.mint === XENCAT_MINT_SOLANA.toBase58()
    && i.parsed.info.authority === user.toBase58()
    && BigInt(i.parsed.info.amount ?? i.parsed.info.tokenAmount?.amount ?? '0') === amount);
  if (tokenBurns.length < 1) reject('NO_TOKEN_BURN', 'no matching SPL burn of XENCAT in the creating transaction');
}

/** Verify one burn against one Solana RPC. */
export async function verifySolanaBurnOn(conn: Connection, nonce: bigint): Promise<VerifiedSolanaBurn> {
  const pda = burnRecordPda(nonce);
  const acc = await conn.getAccountInfo(pda, 'finalized');
  if (!acc) reject('NO_RECORD', `no finalized burn record for nonce ${nonce}`);
  if (!acc!.owner.equals(BURN_PROGRAM)) reject('BAD_RECORD', 'burn record not owned by the burn program');
  const { user, amount } = readBurnRecord(acc!.data, nonce);
  if (amount === 0n) reject('BAD_RECORD', 'zero amount');
  const sig = await creatingSignature(conn, pda);
  const tx = await conn.getParsedTransaction(sig, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  if (!tx) reject('NO_CREATING_TX', 'creating transaction not available');
  checkCreatingInstruction(tx!, pda, user, amount);
  return { nonce, user, amount, creatingTx: sig, slot: tx!.slot };
}

/** Verify on every RPC; all must agree exactly. */
export async function verifySolanaBurn(conns: Connection[], nonce: bigint): Promise<VerifiedSolanaBurn> {
  if (conns.length < 1) reject('CONFIG', 'no Solana RPCs configured');
  const results = await Promise.all(conns.map(c => verifySolanaBurnOn(c, nonce)));
  const a = results[0];
  for (const r of results.slice(1)) {
    if (!r.user.equals(a.user) || r.amount !== a.amount || r.creatingTx !== a.creatingTx)
      reject('RPC_DISAGREE', 'Solana RPCs disagree about this burn');
  }
  return a;
}

export interface X1State { version: bigint; validators: PublicKey[]; threshold: number; }

export async function readValidatorSet(x1: Connection): Promise<X1State> {
  const pda = PublicKey.findProgramAddressSync([Buffer.from('x1_validator_set_v2')], LIGHT_CLIENT)[0];
  const acc = await x1.getAccountInfo(pda, 'finalized');
  if (!acc || !acc.owner.equals(LIGHT_CLIENT) || !acc.data.subarray(0, 8).equals(VALIDATOR_SET_DISC)) reject('X1_STATE', 'cannot read the light-client validator set');
  const d = acc!.data; let o = 8;
  const version = d.readBigUInt64LE(o); o += 8;
  const n = d.readUInt32LE(o); o += 4;
  const validators: PublicKey[] = [];
  for (let i = 0; i < n; i++) { validators.push(new PublicKey(d.subarray(o, o + 32))); o += 32; }
  return { version, validators, threshold: d[o] };
}

/** Has this burn already been minted on X1, through either mint path? */
export async function alreadyMintedOnX1(x1: Connection, nonce: bigint, user: PublicKey): Promise<string | null> {
  const legacy = PublicKey.findProgramAddressSync([Buffer.from('processed_burn'), u64le(nonce)], XENCAT_MINT_PROGRAM_X1)[0];
  const v3 = PublicKey.findProgramAddressSync(
    [Buffer.from('processed_burn_v3'), Buffer.from([ASSET_XENCAT]), u64le(nonce), user.toBuffer()], XENCAT_MINT_PROGRAM_X1)[0];
  const [a, b] = await x1.getMultipleAccountsInfo([legacy, v3], 'confirmed');
  if (a) return `already minted via the legacy path (${legacy.toBase58()})`;
  if (b) return `already minted (${v3.toBase58()})`;
  return null;
}

export interface AttestationRequest { nonce: bigint; user: PublicKey; expectedAmount: bigint; }
export interface Decision { burn: VerifiedSolanaBurn; version: bigint; message: Buffer; }

/** Full decision: everything must pass before anything is signed. */
export async function decide(req: AttestationRequest, solana: Connection[], x1: Connection, signer: PublicKey): Promise<Decision> {
  const set = await readValidatorSet(x1);
  if (set.version < FIRST_TRUSTED_VERSION) reject('UNTRUSTED_SET', `validator set version ${set.version} is not trusted`);
  if (!set.validators.some(v => v.equals(signer))) reject('NOT_IN_SET', 'this attester is not in the current validator set');
  const burn = await verifySolanaBurn(solana, req.nonce);
  if (!burn.user.equals(req.user)) reject('USER_MISMATCH', 'requested user is not the burner');
  if (burn.amount !== req.expectedAmount) reject('AMOUNT_MISMATCH', 'requested amount does not match the burn');
  const minted = await alreadyMintedOnX1(x1, req.nonce, req.user);
  if (minted) reject('ALREADY_MINTED', minted);
  return { burn, version: set.version, message: attestationMessage(req.nonce, req.user, burn.amount, set.version) };
}
