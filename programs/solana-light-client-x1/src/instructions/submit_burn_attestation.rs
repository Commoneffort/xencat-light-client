use anchor_lang::prelude::*;
use crate::state::{X1ValidatorSet, VerifiedBurn, BurnAttestationData};
use crate::errors::LightClientError;

/// Legacy V2 attestation path. PERMANENTLY DISABLED.
///
/// This path never verified signatures cryptographically (format check only) and was
/// superseded by `submit_burn_attestation_v3`. It is kept as an instruction only so old
/// clients get a clear error instead of an unknown-instruction failure.
#[derive(Accounts)]
#[instruction(attestation: BurnAttestationData)]
pub struct SubmitBurnAttestation<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        seeds = [b"x1_validator_set_v2"],
        bump = validator_set.bump
    )]
    pub validator_set: Account<'info, X1ValidatorSet>,

    #[account(
        init,
        payer = user,
        space = 8 + VerifiedBurn::INIT_SPACE,
        seeds = [
            b"verified_burn_v2",
            user.key().as_ref(),
            attestation.burn_nonce.to_le_bytes().as_ref()
        ],
        bump
    )]
    pub verified_burn: Account<'info, VerifiedBurn>,

    pub system_program: Program<'info, System>,
}

pub fn handler(
    _ctx: Context<SubmitBurnAttestation>,
    _attestation: BurnAttestationData,
) -> Result<()> {
    msg!("❌ submit_burn_attestation (V2) is disabled; use submit_burn_attestation_v3");
    err!(LightClientError::InstructionDisabled)
}
