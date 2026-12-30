use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions::ID as IX_SYSVAR_ID;
use crate::state::X1ValidatorSet;
use crate::errors::LightClientError;
use crate::sig_verify::{collect_verified_signatures, require_verified};
use crate::{DOMAIN_SEPARATOR, FIRST_TRUSTED_VERSION};

/// Smallest validator set the bridge accepts.
pub const MIN_VALIDATORS: usize = 3;
/// Matches `#[max_len(10)]` on `X1ValidatorSet::validators`.
pub const MAX_VALIDATORS: usize = 10;

#[derive(Accounts)]
pub struct UpdateValidatorSet<'info> {
    #[account(
        mut,
        seeds = [b"x1_validator_set_v2"],
        bump = validator_set.bump
    )]
    pub validator_set: Account<'info, X1ValidatorSet>,

    /// Signer submitting the update (anyone can submit with valid validator signatures)
    pub signer: Signer<'info>,

    /// Instructions sysvar, used to read the Ed25519 precompile instructions
    /// CHECK: address is constrained to the instructions sysvar
    #[account(address = IX_SYSVAR_ID)]
    pub instructions_sysvar: AccountInfo<'info>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct UpdateValidatorSetParams {
    /// New list of validator public keys
    pub new_validators: Vec<Pubkey>,

    /// New threshold (how many signatures required)
    pub new_threshold: u8,

    /// Signatures from current validators approving this update
    pub approver_signatures: Vec<ValidatorUpdateSignature>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ValidatorUpdateSignature {
    /// Which current validator signed this update
    pub validator_pubkey: Pubkey,

    /// Their Ed25519 signature over the update message
    pub signature: [u8; 64],
}

pub fn handler(
    ctx: Context<UpdateValidatorSet>,
    params: UpdateValidatorSetParams,
) -> Result<()> {
    let validator_set = &mut ctx.accounts.validator_set;

    msg!("🔄 Updating validator set");
    msg!("   Current version: {}", validator_set.version);
    msg!("   Current validators: {}", validator_set.validators.len());
    msg!("   New validators: {}", params.new_validators.len());
    msg!("   New threshold: {}", params.new_threshold);

    // Sets installed through forged signatures (version <= 3) cannot approve anything;
    // only reset_validator_set (upgrade authority) can replace them.
    require!(
        validator_set.version >= FIRST_TRUSTED_VERSION,
        LightClientError::UntrustedValidatorSet
    );

    validate_validator_set(&params.new_validators, params.new_threshold)?;

    let message = create_update_message(
        validator_set.version,
        &params.new_validators,
        params.new_threshold,
    );
    let verified = collect_verified_signatures(&ctx.accounts.instructions_sysvar)?;

    require!(
        !params.approver_signatures.is_empty(),
        LightClientError::InvalidValidatorSetUpdate
    );

    let mut verified_count: u8 = 0;
    let mut seen = std::collections::HashSet::new();
    for sig in &params.approver_signatures {
        require!(seen.insert(sig.validator_pubkey), LightClientError::DuplicateValidator);
        require!(
            validator_set.validators.contains(&sig.validator_pubkey),
            LightClientError::ValidatorNotInSet
        );
        // SECURITY CRITICAL: real cryptographic check
        require_verified(&verified, &sig.validator_pubkey, &message, &sig.signature)?;
        verified_count = verified_count
            .checked_add(1)
            .ok_or(LightClientError::ArithmeticOverflow)?;
    }
    require!(
        verified_count >= validator_set.threshold,
        LightClientError::InsufficientSignatures
    );
    msg!("✓ Verified {} signatures (threshold: {})", verified_count, validator_set.threshold);

    // Version is strictly increasing: it can never return to an earlier value.
    let new_version = validator_set
        .version
        .checked_add(1)
        .ok_or(LightClientError::ArithmeticOverflow)?;

    validator_set.validators = params.new_validators;
    validator_set.threshold = params.new_threshold;
    validator_set.version = new_version;

    msg!("✅ Validator set updated successfully");
    msg!("   New version: {}", new_version);

    Ok(())
}

/// Rules every validator set must satisfy.
///
/// - between MIN_VALIDATORS and MAX_VALIDATORS members, no duplicates, no default key
/// - threshold is a strict majority of the set
pub fn validate_validator_set(validators: &[Pubkey], threshold: u8) -> Result<()> {
    require!(
        validators.len() >= MIN_VALIDATORS,
        LightClientError::InsufficientValidators
    );
    require!(
        validators.len() <= MAX_VALIDATORS,
        LightClientError::TooManyValidators
    );
    let mut seen = std::collections::HashSet::new();
    for v in validators {
        require!(*v != Pubkey::default(), LightClientError::InvalidValidator);
        require!(seen.insert(*v), LightClientError::DuplicateValidator);
    }
    let t = threshold as usize;
    require!(
        t > 0 && t <= validators.len() && t * 2 > validators.len(),
        LightClientError::InvalidThreshold
    );
    Ok(())
}

/// Message current validators sign to approve an update, 32 bytes:
/// sha256(DOMAIN_SEPARATOR || "VALIDATOR_UPDATE" || program_id || current_version
///        || validator_count (u8) || validators || threshold)
pub fn create_update_message(
    current_version: u64,
    new_validators: &[Pubkey],
    new_threshold: u8,
) -> [u8; 32] {
    use anchor_lang::solana_program::hash::hash;

    let mut message_data = Vec::new();
    message_data.extend_from_slice(DOMAIN_SEPARATOR.as_bytes());
    message_data.extend_from_slice(b"VALIDATOR_UPDATE");
    message_data.extend_from_slice(crate::ID.as_ref());
    message_data.extend_from_slice(&current_version.to_le_bytes());
    message_data.push(new_validators.len() as u8);
    for validator in new_validators {
        message_data.extend_from_slice(&validator.to_bytes());
    }
    message_data.push(new_threshold);

    hash(&message_data).to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(n: u8) -> Vec<Pubkey> {
        (1..=n).map(|i| Pubkey::new_from_array([i; 32])).collect()
    }

    #[test]
    fn accepts_majority_threshold() {
        assert!(validate_validator_set(&keys(5), 3).is_ok());
        assert!(validate_validator_set(&keys(3), 2).is_ok());
    }

    #[test]
    fn rejects_attacker_style_sets() {
        // The Dec 2026 attacker set: one validator, threshold 1
        assert!(validate_validator_set(&keys(1), 1).is_err());
        // minority threshold
        assert!(validate_validator_set(&keys(5), 2).is_err());
        // zero / above size
        assert!(validate_validator_set(&keys(5), 0).is_err());
        assert!(validate_validator_set(&keys(5), 6).is_err());
        // duplicates and default key
        let mut dup = keys(4);
        dup.push(dup[0]);
        assert!(validate_validator_set(&dup, 3).is_err());
        let mut with_default = keys(4);
        with_default.push(Pubkey::default());
        assert!(validate_validator_set(&with_default, 3).is_err());
        // too many
        assert!(validate_validator_set(&keys(11), 6).is_err());
    }

    #[test]
    fn update_message_binds_version_and_set() {
        let a = create_update_message(3, &keys(5), 3);
        assert_ne!(a, create_update_message(4, &keys(5), 3));
        assert_ne!(a, create_update_message(3, &keys(4), 3));
        assert_ne!(a, create_update_message(3, &keys(5), 4));
    }
}
