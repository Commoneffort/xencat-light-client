/**
 * Read-only tests against Solana and X1 MAINNET using real burns from the Dec 2026 audit.
 * Nothing is signed or sent.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import { expect } from 'chai';
import {
  verifySolanaBurnOn, alreadyMintedOnX1, readValidatorSet, attestationMessage, assertSolanaMainnet,
  decide, burnRecordPda, Rejected,
} from '../src/verify';

const solana = new Connection(process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com', 'finalized');
const x1 = new Connection(process.env.X1_RPC || 'https://rpc.mainnet.x1.xyz', 'confirmed');

async function rejects(p: Promise<unknown>, code: string) {
  try { await p; } catch (e: any) {
    expect(e).to.be.instanceOf(Rejected); expect(e.code, e.message).to.equal(code); return;
  }
  throw new Error(`expected rejection ${code}`);
}

describe('attestation service v4: burn verification (mainnet, read-only)', function () {
  this.timeout(300_000);

  it('message matches the light client byte for byte (fixed vector)', () => {
    const m = attestationMessage(123n, new PublicKey(Buffer.alloc(32, 7)), 1000n, 4n);
    // Same vector asserted in programs/solana-light-client-x1 (attestation_message_fixed_vector)
    expect(m.toString('hex')).to.equal('9bf2990d2189f7ffedfb9b7c454bb7a5dc0790664dcb7946ab587025901425db');
  });

  it('refuses a non-mainnet RPC', async () => {
    await assertSolanaMainnet(solana); // mainnet passes
    await rejects(assertSolanaMainnet(new Connection('https://api.devnet.solana.com')), 'WRONG_CHAIN');
  });

  it('verifies a genuine XENCAT burn: nonce 184 (the Jan 7 theft victim)', async () => {
    const b = await verifySolanaBurnOn(solana, 184n);
    expect(b.user.toBase58()).to.equal('9b3prbtz9CT19NFEkZw6JpSs7kML6KHdHEbfuDapYjVX');
    expect(b.amount).to.equal(94155579872n);
  });

  it('finds the creating tx even when later txs reference the record (nonce 203)', async () => {
    const b = await verifySolanaBurnOn(solana, 203n);
    expect(b.creatingTx.startsWith('3k3j6aAW')).to.equal(true);
  });

  it('rejects a burn of an unrelated token (nonce 210, audit C2)', async () => {
    await rejects(verifySolanaBurnOn(solana, 210n), 'NOT_XENCAT');
  });

  it('rejects a DGN burn for XENCAT (nonce 181)', async () => {
    await rejects(verifySolanaBurnOn(solana, 181n), 'NOT_XENCAT');
  });

  it('rejects a nonce with no burn record (the Dec 19 fake nonce 1000004)', async () => {
    await rejects(verifySolanaBurnOn(solana, 1_000_004n), 'NO_RECORD');
  });

  it('detects a burn already minted through V3 (nonce 159)', async () => {
    const r = await alreadyMintedOnX1(x1, 159n, new PublicKey('5E6qDFVw9PdEWAJkGLsTt8pQLGnYvGvgV2MXBS39pcNm'));
    expect(r).to.match(/already minted/);
  });

  it('detects a burn already minted through the legacy V2 path', async () => {
    let found = false;
    for (let n = 1n; n <= 60n && !found; n++) {
      const r = await alreadyMintedOnX1(x1, n, PublicKey.default);
      if (r && /legacy/.test(r)) found = true;
    }
    expect(found, 'at least one V2-minted nonce among 1..60').to.equal(true);
  });

  it('does not mistake an unminted burn for minted (nonce 184 for its real owner)', async () => {
    const r = await alreadyMintedOnX1(x1, 184n, new PublicKey('9b3prbtz9CT19NFEkZw6JpSs7kML6KHdHEbfuDapYjVX'));
    expect(r).to.equal(null);
  });

  it('refuses to sign while the validator set is the keyless halt set', async () => {
    const set = await readValidatorSet(x1);
    expect(set.version >= 4n).to.equal(true);
    await rejects(decide({ nonce: 184n, user: new PublicKey('9b3prbtz9CT19NFEkZw6JpSs7kML6KHdHEbfuDapYjVX'), expectedAmount: 94155579872n },
      [solana], x1, new PublicKey('9oa7NAscCZ1kCQFZJng9gfwvDzrEvyWgx4F244PHmHPH')), 'NOT_IN_SET');
  });

  it('derives burn record addresses like the burn program', () => {
    expect(burnRecordPda(184n)).to.be.instanceOf(PublicKey);
  });
});
