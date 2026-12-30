# XENCAT attestation service (V4)

Replaces `validator-attestation-service/` after the December 2026 incident and audit.
Each bridge validator runs one instance. It signs a burn only after checking it on Solana itself.

## What it checks before signing

1. The light-client validator set on X1 is version 4 or higher, and this attester's key is in it.
2. The Solana burn record exists at `finalized` commitment and is owned by the burn program `2ktujS2t9SRXE9cA4UVQJyDFH9genNR4GngfmGffjKkp`.
3. The record's **creating** transaction (oldest successful one) contains exactly one `BurnXencat` call for that record, with the XENCAT mint `7UN8WkBumTUCofVPXCPjNWQ6msQhzrg9tFQRP48Nmw5V`, the record's user and amount, and a matching SPL token burn. The burn program accepts any token, so this is the only place the token is checked.
4. Every configured Solana RPC returns the same result, and every RPC reports Solana mainnet's genesis hash.
5. The requested user and amount equal the record's.
6. The burn was not already minted on X1 through either mint path (`processed_burn` or `processed_burn_v3`).

The signed message is `sha256("XENCAT_X1_BRIDGE_ATTESTATION_V4" || light-client program ID || Solana genesis hash || asset || version || nonce || amount || user)`. It is identical in the light client, this service and the frontend; all three test the vector `9bf2990d…25db`.

## Running

```bash
# a key used ONLY for bridge attestations, never the validator identity key
solana-keygen new -o /etc/xencat/attester.json && chmod 600 /etc/xencat/attester.json

ATTESTER_KEYPAIR=/etc/xencat/attester.json \
SOLANA_RPCS=https://<provider-1>,https://<provider-2> \
API_TOKEN=<shared secret with the frontend proxy> \
npx ts-node src/server.ts        # listens on 127.0.0.1:8080; put TLS (e.g. nginx) in front
```

Its public key must then be added to the validator set with `reset_validator_set` (upgrade authority) or a validator-signed `update_validator_set`.

## Tests

```bash
npx ts-mocha -p ../tsconfig.json -t 300000 test/verify.test.ts   # read-only against mainnet
```
