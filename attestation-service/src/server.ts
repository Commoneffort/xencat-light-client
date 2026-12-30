/**
 * XENCAT bridge attestation service (V4).
 *
 * Audit fixes H3/M3: dedicated signing key from a 0600 file (never the validator identity
 * key in an .env), binds to 127.0.0.1 by default (put TLS in front), optional bearer token,
 * per-IP rate limit, strict input validation, several Solana RPCs that must agree.
 *
 * Environment:
 *   ATTESTER_KEYPAIR   path to a JSON keypair file used ONLY for bridge attestations (required)
 *   SOLANA_RPCS        comma-separated Solana mainnet RPC URLs; at least 2 recommended (required)
 *   X1_RPC             X1 RPC URL (default https://rpc.mainnet.x1.xyz)
 *   HOST, PORT         listen address (default 127.0.0.1:8080)
 *   API_TOKEN          if set, requests need "Authorization: Bearer <token>"
 *   RATE_LIMIT_PER_MIN per-IP request limit (default 20)
 */
import http from 'http';
import fs from 'fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { decide, assertSolanaMainnet, Rejected, ASSET_XENCAT } from './verify';

function loadKeypair(path: string): Keypair {
  const st = fs.statSync(path);
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} must not be readable by group/others (chmod 600)`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path, 'utf8'))));
}

const env = (k: string, d?: string) => { const v = process.env[k] ?? d; if (v === undefined) throw new Error(`${k} is required`); return v; };
const keypair = loadKeypair(env('ATTESTER_KEYPAIR'));
const solana = env('SOLANA_RPCS').split(',').map(s => s.trim()).filter(Boolean).map(u => new Connection(u, 'finalized'));
const x1 = new Connection(env('X1_RPC', 'https://rpc.mainnet.x1.xyz'), 'confirmed');
const HOST = env('HOST', '127.0.0.1'), PORT = Number(env('PORT', '8080'));
const TOKEN = process.env.API_TOKEN;
const LIMIT = Number(env('RATE_LIMIT_PER_MIN', '20'));

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const hits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now(); const recent = (hits.get(ip) ?? []).filter(t => now - t < 60_000);
  recent.push(now); hits.set(ip, recent); return recent.length > LIMIT;
}

const UINT = /^[0-9]{1,20}$/;
function parseRequest(body: any) {
  const nonce = String(body?.burn_nonce ?? ''), amount = String(body?.expected_amount ?? ''), user = String(body?.user ?? '');
  if (!UINT.test(nonce) || !UINT.test(amount)) throw new Rejected('BAD_REQUEST', 'burn_nonce and expected_amount must be non-negative integers');
  const n = BigInt(nonce), a = BigInt(amount);
  if (n >= 2n ** 64n || a >= 2n ** 64n || a === 0n) throw new Rejected('BAD_REQUEST', 'value out of range');
  let pk: PublicKey; try { pk = new PublicKey(user); } catch { throw new Rejected('BAD_REQUEST', 'invalid user'); }
  return { nonce: n, user: pk, expectedAmount: a };
}

function send(res: http.ServerResponse, status: number, obj: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const ip = req.socket.remoteAddress ?? '?';
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok', version: 'v4', attester: keypair.publicKey.toBase58() });
  if (req.method !== 'POST' || req.url !== '/attest-burn') return send(res, 404, { error: 'not found' });
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'unauthorized' });
  if (rateLimited(ip)) return send(res, 429, { error: 'rate limited' });

  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 2048) return send(res, 413, { error: 'body too large' }); }
  try {
    const r = parseRequest(JSON.parse(raw || '{}'));
    const d = await decide(r, solana, x1, keypair.publicKey);
    const signature = nacl.sign.detached(d.message, keypair.secretKey);
    log('SIGNED', { nonce: r.nonce.toString(), user: r.user.toBase58(), amount: d.burn.amount.toString(), version: d.version.toString(), creatingTx: d.burn.creatingTx, ip });
    return send(res, 200, {
      asset_id: ASSET_XENCAT,
      burn_nonce: r.nonce.toString(),
      user: r.user.toBase58(),
      amount: d.burn.amount.toString(),
      validator_set_version: d.version.toString(),
      validator_pubkey: keypair.publicKey.toBase58(),
      message: d.message.toString('hex'),
      signature: bs58.encode(signature),
      signature_bytes: Array.from(signature),
    });
  } catch (e: any) {
    const code = e instanceof Rejected ? e.code : 'INTERNAL';
    log('REJECTED', code, e?.message, { ip });
    return send(res, e instanceof Rejected ? 400 : 500, { error: code, message: e instanceof Rejected ? e.message : 'internal error' });
  }
}

(async () => {
  if (solana.length < 2) log('WARNING: only one Solana RPC configured; use at least two independent providers');
  for (const c of solana) await assertSolanaMainnet(c);
  http.createServer((q, s) => { handle(q, s).catch(() => send(s, 500, { error: 'internal error' })); })
    .listen(PORT, HOST, () => log(`attestation service v4 on ${HOST}:${PORT}, attester ${keypair.publicKey.toBase58()}, ${solana.length} Solana RPCs`));
})().catch(e => { console.error(e); process.exit(1); });
