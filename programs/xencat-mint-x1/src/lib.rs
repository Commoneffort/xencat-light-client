use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount};

pub mod instructions;
pub mod state;
pub mod errors;

use instructions::*;

declare_id!("8kmoPKtLAjjzQRN5i4emUsmWeu3LM5yPWFrsqZVyekhk");

#[program]
pub mod xencat_mint_x1 {
    use super::*;

    // ------------------------------------------------------------------------
    // Dec 2026 incident: the original V2/V3 mint paths are permanently halted
    // (their handlers stay in `instructions/` for reference, unreachable).
    // The only live path is `mint_from_burn_v4`, which does nothing until the
    // upgrade authority creates AND enables the bridge config. It rejects every
    // verified burn recorded before the config's cutoff, because forged,
    // never-minted records from before the light-client fix still exist on-chain.
    // ------------------------------------------------------------------------

    /// Guarded mint path (V4). Inert until `bridge_config.minting_enabled`.
    pub fn mint_from_burn_v4<'info>(
        ctx: Context<'_, '_, '_, 'info, MintFromBurnV4<'info>>,
        burn_nonce: u64,
    ) -> Result<()> {
        instructions::mint_from_burn_v4::handler(ctx, burn_nonce)
    }

    /// Create the bridge config (minting disabled). Upgrade authority only.
    pub fn init_bridge_config(ctx: Context<InitBridgeConfig>, params: BridgeConfigParams) -> Result<()> {
        instructions::bridge_config::init_handler(ctx, params)
    }

    /// Change the bridge config, including the master switch. Upgrade authority only.
    pub fn set_bridge_config(ctx: Context<SetBridgeConfig>, params: BridgeConfigParams) -> Result<()> {
        instructions::bridge_config::set_handler(ctx, params)
    }

    /// HALTED (mint state already initialized)
    pub fn initialize(_ctx: Context<Initialize>, _light_client_program: Pubkey) -> Result<()> {
        err!(errors::MintError::BridgeHalted)
    }

    /// HALTED
    pub fn mint_from_burn<'info>(_ctx: Context<'_, '_, '_, 'info, MintFromBurn<'info>>, _burn_nonce: u64) -> Result<()> {
        msg!("❌ XENCAT bridge minting is halted");
        err!(errors::MintError::BridgeHalted)
    }

    /// HALTED
    pub fn mint_from_burn_v3<'info>(
        _ctx: Context<'_, '_, '_, 'info, MintFromBurnV3<'info>>,
        _burn_nonce: u64,
        _asset_id: u8,
    ) -> Result<()> {
        msg!("❌ XENCAT bridge minting is halted");
        err!(errors::MintError::BridgeHalted)
    }

    /// HALTED (legacy V1 -> V2 migration, already done)
    pub fn transfer_mint_authority(_ctx: Context<TransferMintAuthority>) -> Result<()> {
        err!(errors::MintError::BridgeHalted)
    }

    /// PERMANENTLY revoke the XENCAT mint authority. IRREVERSIBLE. Upgrade authority only.
    pub fn revoke_mint_authority(ctx: Context<RevokeMintAuthority>) -> Result<()> {
        instructions::revoke_mint_authority::handler(ctx)
    }

    /// Create token metadata using MintState PDA authority
    pub fn create_metadata(
        ctx: Context<CreateMetadata>,
        name: String,
        symbol: String,
        uri: String,
    ) -> Result<()> {
        instructions::create_metadata::handler(ctx, name, symbol, uri)
    }
}
