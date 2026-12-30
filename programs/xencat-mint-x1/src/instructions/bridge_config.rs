use anchor_lang::prelude::*;
use crate::errors::MintError;
use crate::program::XencatMintX1;
use crate::state::BridgeConfig;

/// Settings for the guarded mint path (Dec 2026 audit fixes H1, H2, M4).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct BridgeConfigParams {
    /// Master switch. Minting is impossible while false.
    pub minting_enabled: bool,
    /// Reject verified burns recorded by the light client before this unix time.
    /// Must be at or after the light-client signature fix so forged records stay unusable.
    pub min_verified_at: i64,
    /// Reject verified burns while the light client's validator set is below this version.
    pub min_validator_set_version: u64,
    /// Largest single mint, in base units.
    pub per_burn_cap: u64,
    /// Total that may be minted through this path, in base units.
    pub total_cap: u64,
}

fn validate(p: &BridgeConfigParams) -> Result<()> {
    require!(p.min_verified_at > 0, MintError::InvalidBridgeConfig);
    require!(p.min_validator_set_version >= 4, MintError::InvalidBridgeConfig);
    require!(p.per_burn_cap > 0 && p.per_burn_cap <= p.total_cap, MintError::InvalidBridgeConfig);
    Ok(())
}

#[derive(Accounts)]
pub struct InitBridgeConfig<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + BridgeConfig::INIT_SPACE,
        seeds = [b"bridge_config"],
        bump
    )]
    pub bridge_config: Account<'info, BridgeConfig>,

    /// Must be this program's current upgrade authority
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
            @ MintError::InvalidProgramData
    )]
    pub program: Program<'info, XencatMintX1>,

    #[account(
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ MintError::UnauthorizedUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

/// Creates the config with minting DISABLED regardless of `params.minting_enabled`;
/// enabling is always a separate, deliberate `set_bridge_config` call.
pub fn init_handler(ctx: Context<InitBridgeConfig>, params: BridgeConfigParams) -> Result<()> {
    validate(&params)?;
    let c = &mut ctx.accounts.bridge_config;
    c.minting_enabled = false;
    c.min_verified_at = params.min_verified_at;
    c.min_validator_set_version = params.min_validator_set_version;
    c.per_burn_cap = params.per_burn_cap;
    c.total_cap = params.total_cap;
    c.minted_since_reopen = 0;
    c.bump = ctx.bumps.bridge_config;
    msg!("Bridge config created (minting disabled)");
    Ok(())
}

#[derive(Accounts)]
pub struct SetBridgeConfig<'info> {
    #[account(mut, seeds = [b"bridge_config"], bump = bridge_config.bump)]
    pub bridge_config: Account<'info, BridgeConfig>,

    /// Must be this program's current upgrade authority
    pub authority: Signer<'info>,

    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
            @ MintError::InvalidProgramData
    )]
    pub program: Program<'info, XencatMintX1>,

    #[account(
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ MintError::UnauthorizedUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
}

pub fn set_handler(ctx: Context<SetBridgeConfig>, params: BridgeConfigParams) -> Result<()> {
    validate(&params)?;
    let c = &mut ctx.accounts.bridge_config;
    // The record cutoff can only move later, never earlier, so forged pre-fix
    // records can never become mintable again.
    require!(params.min_verified_at >= c.min_verified_at, MintError::InvalidBridgeConfig);
    require!(params.total_cap >= c.minted_since_reopen, MintError::InvalidBridgeConfig);
    c.minting_enabled = params.minting_enabled;
    c.min_verified_at = params.min_verified_at;
    c.min_validator_set_version = params.min_validator_set_version;
    c.per_burn_cap = params.per_burn_cap;
    c.total_cap = params.total_cap;
    msg!("Bridge config updated: minting_enabled={}", c.minting_enabled);
    Ok(())
}
