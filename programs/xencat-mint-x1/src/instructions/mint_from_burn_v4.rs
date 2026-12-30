use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount};
use crate::state::*;
use crate::errors::*;
use solana_light_client_x1::{ID as LIGHT_CLIENT_ID, VerifiedBurnV3, X1ValidatorSet, Asset};

/// Guarded XENCAT mint (V4), the only live mint path after the Dec 2026 incident.
///
/// On top of the V3 checks it enforces (audit IDs in brackets):
/// - the bridge config's master switch (`minting_enabled`)
/// - the validator set is THE light-client PDA, not any light-client-owned account [M2]
/// - the validator set is at or above the trusted version
/// - the verified burn was recorded after the cutoff, so forged pre-fix records can never mint [H1]
/// - the burn nonce was never minted through the legacy V2 path either [H2]
/// - per-burn and total caps [M4]
#[derive(Accounts)]
#[instruction(burn_nonce: u64)]
pub struct MintFromBurnV4<'info> {
    #[account(mut, seeds = [b"mint_state_v2"], bump = mint_state.bump)]
    pub mint_state: Account<'info, MintState>,

    #[account(mut, seeds = [b"bridge_config"], bump = bridge_config.bump)]
    pub bridge_config: Account<'info, BridgeConfig>,

    #[account(mut, address = mint_state.xencat_mint)]
    pub xencat_mint: Account<'info, Mint>,

    /// Replay record for this path: ["processed_burn_v3", 1, nonce, user]
    #[account(
        init,
        payer = user,
        space = 8 + ProcessedBurnV3::INIT_SPACE,
        seeds = [
            b"processed_burn_v3",
            [ASSET_XENCAT].as_ref(),
            burn_nonce.to_le_bytes().as_ref(),
            user.key().as_ref()
        ],
        bump
    )]
    pub processed_burn: Account<'info, ProcessedBurnV3>,

    /// Legacy V2 replay record ["processed_burn", nonce]. Must NOT exist: if it does,
    /// this burn was already minted through the old path.
    /// CHECK: address is derived from seeds; only its emptiness is read
    #[account(
        seeds = [b"processed_burn", burn_nonce.to_le_bytes().as_ref()],
        bump,
        constraint = legacy_processed_burn.data_is_empty() @ MintError::AlreadyMintedViaLegacyPath
    )]
    pub legacy_processed_burn: UncheckedAccount<'info>,

    #[account(
        mut,
        constraint = user_token_account.owner == user.key() @ MintError::InvalidUser,
        constraint = user_token_account.mint == xencat_mint.key() @ MintError::InvalidMint
    )]
    pub user_token_account: Account<'info, TokenAccount>,

    #[account(mut)]
    pub user: Signer<'info>,

    /// The light client's validator set, pinned by address [M2]
    #[account(
        seeds = [b"x1_validator_set_v2"],
        bump = validator_set.bump,
        seeds::program = LIGHT_CLIENT_ID
    )]
    pub validator_set: Account<'info, X1ValidatorSet>,

    #[account(
        seeds = [
            b"verified_burn_v3",
            [ASSET_XENCAT].as_ref(),
            user.key().as_ref(),
            burn_nonce.to_le_bytes().as_ref()
        ],
        bump = verified_burn.bump,
        seeds::program = LIGHT_CLIENT_ID,
        constraint = verified_burn.user == user.key() @ MintError::InvalidUser,
        constraint = verified_burn.burn_nonce == burn_nonce @ MintError::NonceMismatch,
        constraint = verified_burn.asset_id == ASSET_XENCAT @ MintError::AssetMismatch,
    )]
    pub verified_burn: Account<'info, VerifiedBurnV3>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub const ASSET_XENCAT: u8 = 1;

pub fn handler<'info>(
    ctx: Context<'_, '_, '_, 'info, MintFromBurnV4<'info>>,
    burn_nonce: u64,
) -> Result<()> {
    require!(Asset::from_u8(ASSET_XENCAT)? == Asset::XENCAT, MintError::AssetNotMintable);

    let config = &ctx.accounts.bridge_config;
    let verified = &ctx.accounts.verified_burn;
    let validator_set = &ctx.accounts.validator_set;

    require!(config.minting_enabled, MintError::BridgeHalted);
    require!(
        validator_set.version >= config.min_validator_set_version,
        MintError::ValidatorSetVersionMismatch
    );
    require!(verified.verified_at >= config.min_verified_at, MintError::StaleVerifiedBurn);

    let amount = verified.amount;
    require!(amount > 0 && amount <= config.per_burn_cap, MintError::AmountExceedsCap);
    let minted_after = config
        .minted_since_reopen
        .checked_add(amount)
        .ok_or(MintError::Overflow)?;
    require!(minted_after <= config.total_cap, MintError::TotalCapExceeded);

    msg!("Minting {} XENCAT (nonce {}, user {})", amount, burn_nonce, verified.user);

    let bump = [ctx.accounts.mint_state.bump];
    let seeds: &[&[u8]] = &[b"mint_state_v2", &bump];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            MintTo {
                mint: ctx.accounts.xencat_mint.to_account_info(),
                to: ctx.accounts.user_token_account.to_account_info(),
                authority: ctx.accounts.mint_state.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;

    let processed = &mut ctx.accounts.processed_burn;
    processed.asset_id = ASSET_XENCAT;
    processed.nonce = burn_nonce;
    processed.user = ctx.accounts.user.key();
    processed.amount = amount;
    processed.processed_at = Clock::get()?.unix_timestamp;

    // Validator fees, one remaining account per validator, in set order
    let fee = ctx.accounts.mint_state.fee_per_validator;
    if fee > 0 {
        for (i, validator_pubkey) in validator_set.validators.iter().enumerate() {
            let acct = ctx.remaining_accounts.get(i).ok_or(MintError::MissingValidatorAccount)?;
            require!(acct.key() == *validator_pubkey, MintError::InvalidValidatorAccount);
            require!(acct.is_writable, MintError::ValidatorAccountNotWritable);
            anchor_lang::solana_program::program::invoke(
                &anchor_lang::solana_program::system_instruction::transfer(
                    ctx.accounts.user.key,
                    acct.key,
                    fee,
                ),
                &[ctx.accounts.user.to_account_info(), acct.to_account_info()],
            )?;
        }
    }

    let config = &mut ctx.accounts.bridge_config;
    config.minted_since_reopen = minted_after;
    let mint_state = &mut ctx.accounts.mint_state;
    mint_state.processed_burns_count = mint_state.processed_burns_count.saturating_add(1);
    mint_state.total_minted = mint_state.total_minted.saturating_add(amount);

    emit!(MintedFromBurnV4 { nonce: burn_nonce, user: ctx.accounts.user.key(), amount });
    Ok(())
}

#[event]
pub struct MintedFromBurnV4 {
    pub nonce: u64,
    pub user: Pubkey,
    pub amount: u64,
}
