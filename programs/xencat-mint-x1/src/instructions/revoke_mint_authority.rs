use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, SetAuthority, Token};
use anchor_spl::token::spl_token::instruction::AuthorityType;
use crate::errors::MintError;
use crate::program::XencatMintX1;
use crate::state::MintState;

/// PERMANENTLY revoke the XENCAT mint authority (sets it to none). IRREVERSIBLE.
///
/// After this, no program and no key can ever mint XENCAT on this mint again.
/// Only the program's upgrade authority can call it.
#[derive(Accounts)]
pub struct RevokeMintAuthority<'info> {
    #[account(
        seeds = [b"mint_state_v2"],
        bump = mint_state.bump
    )]
    pub mint_state: Account<'info, MintState>,

    #[account(
        mut,
        address = mint_state.xencat_mint,
        constraint = xencat_mint.mint_authority.contains(&mint_state.key()) @ MintError::InvalidMintAuthority
    )]
    pub xencat_mint: Account<'info, Mint>,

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

    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<RevokeMintAuthority>) -> Result<()> {
    let bump = [ctx.accounts.mint_state.bump];
    let seeds: &[&[u8]] = &[b"mint_state_v2", &bump];
    let signer = &[seeds];

    token::set_authority(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            SetAuthority {
                current_authority: ctx.accounts.mint_state.to_account_info(),
                account_or_mint: ctx.accounts.xencat_mint.to_account_info(),
            },
            signer,
        ),
        AuthorityType::MintTokens,
        None,
    )?;

    msg!("🔒 XENCAT mint authority permanently revoked by {}", ctx.accounts.authority.key());
    Ok(())
}
