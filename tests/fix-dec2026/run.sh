#!/usr/bin/env bash
# Runs the Dec 2026 signature-verification regression suite on a throwaway local validator.
# Uses non-default ports so it never collides with a production validator on the same host.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SO="${SO:-$ROOT/target/deploy/solana_light_client_x1.so}"
MINT_SO="${MINT_SO:-$ROOT/target/deploy/xencat_mint_x1.so}"
# Throwaway upgrade authority for the local validator only; generated on first run, never committed.
[ -f "$HERE/fixtures/test-upgrade-authority.json" ] || solana-keygen new --no-bip39-passphrase -s -o "$HERE/fixtures/test-upgrade-authority.json" >/dev/null
AUTH="$(solana-keygen pubkey "$HERE/fixtures/test-upgrade-authority.json")"
LEDGER="$(mktemp -d)"

solana-test-validator --reset --quiet --ledger "$LEDGER" \
  --rpc-port 18899 --faucet-port 19900 --gossip-port 18001 --dynamic-port-range 18002-18040 \
  --upgradeable-program BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5 "$SO" "$AUTH" \
  --upgradeable-program 8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk "$MINT_SO" "$AUTH" \
  --account GPzF2wcsV5PxWTQRNGRPmkTZPiDM1kcFfpiCGeraXnSJ "$HERE/fixtures/validator_set_mainnet.json" \
  --account CpEv4bdRv8SLT3N8KpaPVcdqdCM9nzahjMYXgDsxdQ1W "$HERE/fixtures/mint_state_v2_version4_TEST_ONLY.json" \
  --account DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb "$HERE/fixtures/xencat_mint_mainnet.json" \
  --account 862EMtoC8W9kLPE1CdtibWkqx1aKxJhNA6SwmnLf4V4c "$HERE/fixtures/legacy_processed_burn_nonce1.json" &
VALIDATOR_PID=$!
trap 'kill $VALIDATOR_PID 2>/dev/null || true; wait $VALIDATOR_PID 2>/dev/null || true; rm -rf "$LEDGER"' EXIT

for _ in $(seq 1 60); do
  solana cluster-version -u http://127.0.0.1:18899 >/dev/null 2>&1 && break
  sleep 1
done

cd "$ROOT"
TEST_RPC=http://127.0.0.1:18899 npx ts-mocha -p ./tsconfig.json -t 120000 tests/fix-dec2026/signature-verification.test.ts "$@"
