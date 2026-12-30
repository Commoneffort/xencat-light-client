# XENCAT Light Client Bridge (closed)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

> **The bridge is permanently closed.** Since 2026-12-30 no XENCAT and no DGN can ever be minted on X1.
> **Do not burn XENCAT on Solana to bridge it**: nothing can be received on X1 and burned tokens cannot be recovered.
> See **[INCIDENT-2026-12.md](INCIDENT-2026-12.md)** for what happened.

This repository contains the X1 side of a bridge that moved XENCAT (and briefly DGN) from Solana to X1: a user
burned tokens on Solana, X1 validators attested to the burn, and the X1 programs minted the same amount.

In November and December 2026 attackers minted about 11.02 trillion unbacked XENCAT and 1 DGN because the light
client never verified validator signatures. The flaw was fixed, and the bridge was then closed for good: the XENCAT
mint authority is revoked and the light client is immutable.

## Current on-chain state

### X1 mainnet

| Component | Address | State |
| --- | --- | --- |
| Light client | `BXBZtvFfCtCapQgqFTxGQ9hgJTQZUoHFzBXD2V3ys5C5` | **Immutable.** Real Ed25519 verification; validator set frozen at v4 (three keyless addresses); rejects DGN |
| XENCAT mint program | `8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk` | All mint paths halted; no longer holds mint authority |
| DGN mint program | `4YPipW8txxY3N7gHdj4NLhu8YxybHgarx5dJQCdCnQHs` | Immutable; can only mint through the frozen light client, so it never can |
| XENCAT token (X1) | `DQ6sApYPMJ8LwpvyUjthL7amykNBJ3fx5jZi2koN7vHb` | **Mint authority: none.** Supply fixed at 5,074,790,253,506.495483 |
| DGN token (X1) | `84PxDRsNyiRJU4gfFiD7RqvZzqh5FdqXjDdtFV3N3oxc` | Supply 3, no further minting possible |

The validator set account is `GPzF2wcsV5PxWTQRNGRPmkTZPiDM1kcFfpiCGeraXnSJ`. Its members are program-derived
addresses (`BsfcwtPGmhNGo4bLzRoxz6LyXLEuxNp4CYufcyDgwQNk`, `CW73DoVqBpcr3o6iLwKjw7njMgXHyL6mdHHMKNaLy83x`,
`6UZkDYmnt4spUud36UgPHfwZbmNWEXxXRjteZTtC75X7`) with no private keys, so no attestation or set update can be signed.

### Solana mainnet

| Component | Address | Note |
| --- | --- | --- |
| XENCAT token | `7UN8WkBumTUCofVPXCPjNWQ6msQhzrg9tFQRP48Nmw5V` | |
| Burn program | `2ktujS2t9SRXE9cA4UVQJyDFH9genNR4GngfmGffjKkp` | Immutable. Still accepts burns, of **any** token, and they can no longer be bridged |

## How it worked

```
Solana                                   X1
burn program ──(burn record)──┐          light client ──(verified burn)──► XENCAT / DGN mint program
                              ▼                ▲
                  validator attestation services: check the burn, sign
                  sha256(domain || ... || nonce || amount || user)
```

1. The user burned XENCAT through the Solana burn program, which stored a burn record (user, amount, nonce).
2. Each validator's attestation service checked the burn and signed an attestation.
3. The user submitted 3 of 5 signatures to the light client, which recorded a verified burn.
4. The mint program minted the burned amount and paid each validator 0.01 XNT.

Step 3 accepted any 64 bytes as a signature until 2026-12-29. That is the vulnerability.

## Repository layout

| Path | Contents |
| --- | --- |
| `programs/solana-light-client-x1/` | Light client (deployed, immutable). Signature checks in `src/sig_verify.rs` |
| `programs/xencat-mint-x1/` | XENCAT mint program (deployed, halted) |
| `programs/dgn-mint-x1/` | DGN mint program (deployed, immutable) |
| `solana-burn-program/` | Solana burn program source (deployed, immutable) |
| `attestation-service/` | Attestation service rewritten after the audit (not deployed; kept for reference) |
| `scripts/incident-2026-12/` | Scripts used to reset the validator set and revoke the XENCAT mint authority |
| `tests/fix-dec2026/` | Regression suite for the fix, run on cloned mainnet accounts |

## Building and testing

The deployed binaries are reproducible with the Solana 2.2.20 toolchain:

```bash
cd programs/solana-light-client-x1 && cargo-build-sbf   # sha256 9264b0f9...fcff9
cd programs/xencat-mint-x1 && cargo-build-sbf           # sha256 9d8eb835...e55d
```

```bash
cargo test --lib --manifest-path programs/solana-light-client-x1/Cargo.toml   # 18 unit tests
tests/fix-dec2026/run.sh                                                      # 38 end-to-end cases
npx ts-mocha -p ./tsconfig.json -t 300000 attestation-service/test/verify.test.ts   # 12 read-only mainnet cases
```

`run.sh` starts a throwaway local validator on non-default ports with the fixed programs and cloned mainnet
accounts, and replays the December attacks against them.

## Documentation

- **[INCIDENT-2026-12.md](INCIDENT-2026-12.md)**: post-mortem, fixes and final state. Start here.
- **[CHANGELOG.md](CHANGELOG.md)**: version history.
- The other documents (design, deployment guides, `SECURITY_AUDIT.md`, `RED_TEAM_TESTS.md`, `TESTS.md`,
  `FINAL_V2_SECURITY_REPORT.md`, `V2_MIGRATION_SECURITY_REPORT.md`, `PROJECT_STATUS.md` and others) are
  **historical**. They describe the bridge as it was believed to work before the incident; their security claims,
  including signature verification, were wrong. Each carries a notice at the top.

## License

MIT, see [LICENSE](LICENSE).
