use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions::ID as IX_SYSVAR_ID;
use crate::state::{X1ValidatorSet, VerifiedBurnV3, BurnAttestationDataV3, Asset};
use crate::errors::LightClientError;
use crate::sig_verify::{collect_verified_signatures, require_verified};
use crate::{ATTESTATION_DOMAIN, FIRST_TRUSTED_VERSION, MAX_BURN_AMOUNT, SOLANA_MAINNET_GENESIS_HASH};

/// Submit burn attestation with asset awareness (V3)
///
/// The transaction must contain one Ed25519 precompile instruction per attestation,
/// each signing the 32-byte attestation message with that validator's key (see
/// `sig_verify`). Attestations without a matching verified Ed25519 signature are rejected.
///
/// Security properties:
/// - Every counted attestation is a real Ed25519 signature by a current validator
/// - Signatures are bound to asset, validator-set version, nonce, amount and user
/// - Only the burn's own user can submit it (no front-running of someone else's attestation)
/// - DGN (asset_id 2) is permanently disabled
#[derive(Accounts)]
#[instruction(asset_id: u8, burn_nonce: u64)]
pub struct SubmitBurnAttestationV3<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    /// X1 validator set
    #[account(
        seeds = [b"x1_validator_set_v2"],
        bump = validator_set.bump
    )]
    pub validator_set: Account<'info, X1ValidatorSet>,

    /// Verified burn PDA V3. Seeds: ["verified_burn_v3", asset_id, user, nonce]
    #[account(
        init,
        payer = user,
        space = 8 + VerifiedBurnV3::INIT_SPACE,
        seeds = [
            b"verified_burn_v3",
            asset_id.to_le_bytes().as_ref(),
            user.key().as_ref(),
            burn_nonce.to_le_bytes().as_ref()
        ],
        bump
    )]
    pub verified_burn: Account<'info, VerifiedBurnV3>,

    pub system_program: Program<'info, System>,

    /// Instructions sysvar, used to read the Ed25519 precompile instructions
    /// CHECK: address is constrained to the instructions sysvar
    #[account(address = IX_SYSVAR_ID)]
    pub instructions_sysvar: AccountInfo<'info>,
}

pub fn handler(
    ctx: Context<SubmitBurnAttestationV3>,
    asset_id: u8,
    burn_nonce: u64,
    attestation: BurnAttestationDataV3,
) -> Result<()> {
    // Validate attestation data matches instruction parameters
    require!(
        attestation.asset_id == asset_id,
        LightClientError::InvalidAttestation
    );
    require!(
        attestation.burn_nonce == burn_nonce,
        LightClientError::InvalidAttestation
    );
    // SECURITY: the signed user must be the submitter, otherwise anyone who sees an
    // attestation could submit it first and have the verified burn recorded for themselves.
    require!(
        attestation.user == ctx.accounts.user.key(),
        LightClientError::AttestationUserMismatch
    );

    msg!("🔐 Verifying X1 validator attestations (V3, Ed25519 precompile)");
    msg!("   Asset ID: {}", attestation.asset_id);
    msg!("   Burn nonce: {}", attestation.burn_nonce);
    msg!("   User: {}", attestation.user);
    msg!("   Amount: {}", attestation.amount);
    msg!("   Validator set version: {}", attestation.validator_set_version);
    msg!("   Attestations received: {}", attestation.attestations.len());

    // Validate asset_id is known, and that it is still enabled
    let asset = Asset::from_u8(attestation.asset_id)?;
    require!(asset == Asset::XENCAT, LightClientError::AssetDisabled);
    msg!("✓ Asset validated: {:?}", asset);

    // Sanity bound: no single burn can exceed the total Solana XENCAT supply
    require!(
        attestation.amount > 0 && attestation.amount <= MAX_BURN_AMOUNT,
        LightClientError::AmountOutOfRange
    );

    let validator_set = &ctx.accounts.validator_set;

    // Sets installed through forged signatures (version <= 3) are never trusted
    require!(
        validator_set.version >= FIRST_TRUSTED_VERSION,
        LightClientError::UntrustedValidatorSet
    );

    // Attestations must be for the CURRENT validator set version
    require!(
        attestation.validator_set_version == validator_set.version,
        LightClientError::InvalidValidatorSetVersion
    );
    msg!("✓ Version matches current: {}", validator_set.version);

    // Message validators sign:
    // hash(DOMAIN_SEPARATOR || asset_id || validator_set_version || burn_nonce || amount || user)
    let message = create_attestation_message_v3(
        attestation.asset_id,
        attestation.burn_nonce,
        attestation.user,
        attestation.amount,
        attestation.validator_set_version,
    );

    // Signatures verified by the runtime's Ed25519 precompile in this transaction
    let verified = collect_verified_signatures(&ctx.accounts.instructions_sysvar)?;

    let mut valid_count: u8 = 0;
    let mut seen_validators = std::collections::HashSet::new();

    for attest in &attestation.attestations {
        require!(
            seen_validators.insert(attest.validator_pubkey),
            LightClientError::DuplicateValidator
        );
        require!(
            validator_set.validators.contains(&attest.validator_pubkey),
            LightClientError::UnknownValidator
        );

        // SECURITY CRITICAL: real cryptographic check
        require_verified(&verified, &attest.validator_pubkey, &message, &attest.signature)?;

        msg!("   ✅ Verified signature: {}", attest.validator_pubkey);
        valid_count = valid_count
            .checked_add(1)
            .ok_or(LightClientError::ArithmeticOverflow)?;
    }

    require!(
        valid_count >= validator_set.threshold,
        LightClientError::InsufficientAttestations
    );
    msg!("✅ Threshold met: {}/{}", valid_count, validator_set.threshold);

    let verified_burn = &mut ctx.accounts.verified_burn;
    verified_burn.asset_id = attestation.asset_id;
    verified_burn.burn_nonce = attestation.burn_nonce;
    verified_burn.user = ctx.accounts.user.key();
    verified_burn.amount = attestation.amount;
    verified_burn.verified_at = Clock::get()?.unix_timestamp;
    verified_burn.processed = false;
    verified_burn.bump = ctx.bumps.verified_burn;

    msg!("✅ Burn verified and stored with asset_id={}!", attestation.asset_id);

    Ok(())
}

/// Attestation message (V4), 32 bytes:
/// sha256(ATTESTATION_DOMAIN || light_client_program_id || solana_genesis_hash
///        || asset_id || validator_set_version || burn_nonce || amount || user)
///
/// Binding the program ID and the source chain's genesis hash means a signature made for
/// devnet, a test deployment or another bridge can never be replayed here (audit M1).
pub fn create_attestation_message_v3(
    asset_id: u8,
    burn_nonce: u64,
    user: Pubkey,
    amount: u64,
    validator_set_version: u64,
) -> [u8; 32] {
    use anchor_lang::solana_program::hash::hash;

    let mut message_data = Vec::new();
    message_data.extend_from_slice(ATTESTATION_DOMAIN.as_bytes());
    message_data.extend_from_slice(crate::ID.as_ref());
    message_data.extend_from_slice(&SOLANA_MAINNET_GENESIS_HASH);
    message_data.push(asset_id);
    message_data.extend_from_slice(&validator_set_version.to_le_bytes());
    message_data.extend_from_slice(&burn_nonce.to_le_bytes());
    message_data.extend_from_slice(&amount.to_le_bytes());
    message_data.extend_from_slice(&user.to_bytes());

    hash(&message_data).to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_attestation_message_v3_differs_by_asset() {
        let user = Pubkey::new_unique();
        let xencat_msg = create_attestation_message_v3(1, 123, user, 1000, 1);
        let dgn_msg = create_attestation_message_v3(2, 123, user, 1000, 1);
        assert_ne!(xencat_msg, dgn_msg, "Asset-aware messages must differ");
    }

    #[test]
    fn test_attestation_message_v3_deterministic() {
        let user = Pubkey::new_unique();
        let msg1 = create_attestation_message_v3(1, 123, user, 1000, 1);
        let msg2 = create_attestation_message_v3(1, 123, user, 1000, 1);
        assert_eq!(msg1, msg2, "Message creation must be deterministic");
    }

    #[test]
    fn attestation_message_fixed_vector() {
        // Same vector asserted in attestation-service/test/verify.test.ts
        let m = create_attestation_message_v3(1, 123, Pubkey::new_from_array([7u8; 32]), 1000, 4);
        let hex: String = m.iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(hex, "9bf2990d2189f7ffedfb9b7c454bb7a5dc0790664dcb7946ab587025901425db");
    }

    #[test]
    fn genesis_constant_is_solana_mainnet() {
        use std::str::FromStr;
        let g = Pubkey::from_str("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d").unwrap();
        assert_eq!(g.to_bytes(), SOLANA_MAINNET_GENESIS_HASH);
    }

    #[test]
    fn message_is_not_the_old_unbound_v3_format() {
        use anchor_lang::solana_program::hash::hash;
        let user = Pubkey::new_unique();
        let mut old = Vec::new();
        old.extend_from_slice(crate::DOMAIN_SEPARATOR.as_bytes());
        old.push(1);
        old.extend_from_slice(&4u64.to_le_bytes());
        old.extend_from_slice(&123u64.to_le_bytes());
        old.extend_from_slice(&1000u64.to_le_bytes());
        old.extend_from_slice(&user.to_bytes());
        assert_ne!(hash(&old).to_bytes(), create_attestation_message_v3(1, 123, user, 1000, 4));
    }

    #[test]
    fn test_attestation_message_v3_binds_version() {
        let user = Pubkey::new_unique();
        assert_ne!(
            create_attestation_message_v3(1, 123, user, 1000, 3),
            create_attestation_message_v3(1, 123, user, 1000, 4)
        );
    }
}
