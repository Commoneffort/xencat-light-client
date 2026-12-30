use anchor_lang::prelude::*;
use crate::state::X1ValidatorSet;
use crate::errors::LightClientError;
use crate::instructions::update_validator_set::validate_validator_set;
use crate::program::SolanaLightClientX1;

/// Emergency recovery: replace the validator set, signed by the program's upgrade authority.
///
/// Why this exists: in Dec 2026 an attacker used forged signatures to install a validator
/// set they alone control, so the normal validator-signed update path cannot recover it.
/// The upgrade authority can already replace the whole program, so this instruction adds
/// no new trust; it only gives a safe, auditable way to install a new set.
///
/// The version is always incremented, so it can never return to a value an older mint
/// program might be pinned to (XENCAT and DGN mint states are pinned to version 1).
/// Once the program is made immutable (upgrade authority set to none) this instruction
/// can never be used again.
#[derive(Accounts)]
pub struct ResetValidatorSet<'info> {
    #[account(
        mut,
        seeds = [b"x1_validator_set_v2"],
        bump = validator_set.bump
    )]
    pub validator_set: Account<'info, X1ValidatorSet>,

    /// Must be this program's current upgrade authority
    pub authority: Signer<'info>,

    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
            @ LightClientError::InvalidProgramData
    )]
    pub program: Program<'info, SolanaLightClientX1>,

    #[account(
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ LightClientError::UnauthorizedUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
}

pub fn handler(
    ctx: Context<ResetValidatorSet>,
    new_validators: Vec<Pubkey>,
    new_threshold: u8,
) -> Result<()> {
    validate_validator_set(&new_validators, new_threshold)?;

    let validator_set = &mut ctx.accounts.validator_set;
    let old_version = validator_set.version;
    let new_version = old_version
        .checked_add(1)
        .ok_or(LightClientError::ArithmeticOverflow)?;

    validator_set.validators = new_validators;
    validator_set.threshold = new_threshold;
    validator_set.version = new_version;

    msg!("⚠️  Validator set reset by upgrade authority {}", ctx.accounts.authority.key());
    msg!("   Version: {} -> {}", old_version, new_version);
    msg!("   Validators: {}", validator_set.validators.len());
    msg!("   Threshold: {}", new_threshold);

    Ok(())
}
