# Incident report: forged attestations on the XENCAT X1 bridge (December 2026)

**Status: the bridge is permanently closed.** Since 2026-12-30 no XENCAT and no DGN can ever be minted on X1.
Do not burn XENCAT on Solana to bridge it: nothing can be received on X1, and burned tokens cannot be recovered.

## Summary

The light client (`BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5`) never verified validator signatures
cryptographically. Its `verify_ed25519_signature` only checked that a signature was 64 bytes long, so any
bytes, including all zeros, were accepted as a validator's approval. The same no-op guarded validator-set updates.

Attackers used this to mint about **11.02 trillion unbacked XENCAT and 1 unbacked DGN**, and on 2026-12-19
replaced the validator set with their own wallet as the only validator.

No validator key was stolen, no server was breached and the deployed program was not tampered with: the deployed
bytecode was byte-identical to this repository's source. The flaw was present from the first commit.

## Timeline (UTC)

| Date | Event |
| --- | --- |
| 2025-12-27 | First commit; signature check already a no-op |
| 2026-01-06 | Light client V3 deployed with the same no-op check |
| 2026-01-07 | Burn 184 minted to a different wallet than the burner, using genuine signatures for the burner's address. Both receiving wallets were funded by the burner minutes earlier, so no one lost funds, but the light client should have refused it |
| 2026-08-12 | `2SAuL1mFpR1ZpfHvG4BWHeXiAQnGiwL7V6gKsnvSG1wZ` mints 1 XENCAT with a fake nonce (probe) |
| 2026-11-13 to 11-15 | `Fr3Gm9FLWZoPnca5cHnpJhWbEmXYm686kzQ8XRWrDqR3` mints 15,500,005,001 XENCAT with invalid signatures |
| 2026-12-19 07:02 to 07:10 | `3AjKf882UPLWfrzFFpeoBhH3kWGHJifoP8HQWV6WSz3P` drains three unrelated X1 programs (X1 OTC Escrow, XNM Airdrop Tracker, Molt Battle; about 1,054 XNT) |
| 2026-12-19 08:56 to 09:10 | `3AjKf882…` mints 11,000,002,000,002 XENCAT and 1 DGN with all-zero signatures |
| 2026-12-19 09:14 | `3AjKf882…` rotates the validator set to version 3 with itself as sole validator (threshold 1) |
| 2026-12-29 | XENCAT mint halted; light client fixed and redeployed; validator set reset to three keyless addresses (v4) |
| 2026-12-30 | XENCAT mint authority revoked; light client made immutable; bridge permanently closed |

## Impact

| Token | Minted on X1 by the attacks | Supply after closure | Backed by Solana burns |
| --- | --- | --- | --- |
| XENCAT `DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb` | 11,015,502,005,004 | 5,074,790,253,506.495483 (5.94T was later burned) | ≤ 27,058,879 |
| DGN `84PxDRsNyiRJU4gfFiD7RqvZzqh5FdqXjDdtFV3N3oxc` | 1 | 3 | 2 |

All 162 attestations the light client ever accepted were re-verified with Ed25519: 136 carry at least three
valid validator signatures and match their Solana burn records exactly; 26 are forged.

## Root causes

1. **No signature verification** in `submit_burn_attestation(_v3)` and `update_validator_set` (critical).
2. **The attestation service could be tricked**: it identified a burn's token from the burn record's most recent
   transaction (`limit: 1`) without checking that the transaction succeeded or created the record. Because the
   immutable Solana burn program (`2ktujS2t9SRXE9cA4UVQJyDFH9genNR4GngfmGffjKkp`) burns **any** token and does not
   record which, honest validators could have been made to sign XENCAT mints for worthless tokens (critical).
3. **The submitter did not have to be the burn's user** (high).
4. **Separate replay records** for the V2 and V3 mint paths allowed one burn to be minted twice (high).
5. **Signatures were not bound to program or chain**, and the signing key was the validator identity key, stored
   in plaintext on a public HTTP service (high/medium).

## Why the security reviews missed it

Every review in this repository was internal; there was never a third-party audit. The reports claim full
coverage, including signature checks, but none read the 10-line verification function, whose own comments say it
performs no cryptographic check. `RED_TEAM_TESTS.md` test 5.1 submitted fake signatures, saw a rejection caused by
the duplicate-validator check, and recorded it as a security improvement. Test attestations with garbage
signatures sent by the team's own key in December 2025 were all accepted, and that was not noticed.

## Fixes and closure

Deployed to X1 mainnet:

- **Light client** (build `9264b0f95146003e2946c4d3f1bb63e3d8bd9af0fdbad9ee7632a77bb8dfcff9`): real Ed25519
  verification through the precompile (`src/sig_verify.rs`), with instruction-index checks; message bound to the
  program ID and Solana's genesis hash; submitter must be the burn's user; per-burn ceiling; DGN rejected;
  validator sets at version 3 or below untrusted; V2 path and re-initialization disabled. Then made **immutable**.
  Its validator set is frozen at version 4 with three program-derived addresses for which no private key exists.
- **XENCAT mint program** (build `9d8eb83561ea9d33eab16a356e7212d69ee77d3b26de72647100c47c7d5fe55d`): V2/V3 mint
  paths halted; `revoke_mint_authority` executed in tx
  `3XuFQnkMxHX4iHa6qAUs27JhBNhvxCm7cor1vkxeVE66BaT8KuWUwrxBwVtFAcHhPyqbwYF3KTJko7hdmJhCDnq2`. The XENCAT mint
  authority is now none, so the supply is fixed forever.
- **DGN**: the DGN mint program was already immutable and can only mint through the light client, which now
  rejects DGN and can never change. All three existing DGN verified records are already used.

Not deployed, kept for reference: the rewritten attestation service (`attestation-service/`) and the guarded
`mint_from_burn_v4` path, which is inert without a bridge config and could not mint anyway after the revocation.

## Verification

- `tests/fix-dec2026/run.sh`: 38 end-to-end cases on a local validator with cloned mainnet accounts, including
  the Dec 19 attack replayed against the old binary (succeeds) and the fixed one (rejected).
- `attestation-service/test/verify.test.ts`: 12 read-only cases against real mainnet burns.
- `cargo test --lib` in `programs/solana-light-client-x1`: 18 unit tests.
- After closure, every mint and reopening path was simulated on mainnet and rejected.

The historical design, deployment and audit documents in this repository describe the bridge as it was claimed to
work before this incident. Several of their security claims were wrong; each carries a notice pointing here.
