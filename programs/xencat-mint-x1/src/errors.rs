use anchor_lang::prelude::*;

#[error_code]
pub enum MintError {
    #[msg("Burn nonce already processed (replay attack)")]
    BurnAlreadyProcessed,

    #[msg("Invalid burn proof")]
    InvalidBurnProof,

    #[msg("Amount mismatch")]
    AmountMismatch,

    #[msg("User mismatch")]
    UserMismatch,

    #[msg("Arithmetic overflow")]
    ArithmeticOverflow,

    #[msg("Proof already processed (replay attack)")]
    ProofAlreadyProcessed,

    #[msg("Invalid user - proof belongs to different user")]
    InvalidUser,

    #[msg("Nonce mismatch between proof and request")]
    NonceMismatch,

    #[msg("Arithmetic overflow in fee calculation")]
    Overflow,

    #[msg("Missing validator account in remaining_accounts")]
    MissingValidatorAccount,

    #[msg("Invalid validator account - does not match validator set")]
    InvalidValidatorAccount,

    #[msg("Validator account must be writable to receive fees")]
    ValidatorAccountNotWritable,

    #[msg("Validator set version mismatch - mint state expects different version")]
    ValidatorSetVersionMismatch,

    #[msg("Invalid mint decimals - must be 6")]
    InvalidMintDecimals,

    #[msg("Authority has already been migrated to V2")]
    AlreadyMigrated,

    #[msg("Invalid mint authority - does not match expected PDA")]
    InvalidMintAuthority,

    #[msg("Unauthorized: caller is not the authority")]
    Unauthorized,

    #[msg("Asset not mintable by this program - this program only mints XENCAT (asset_id=1)")]
    AssetNotMintable,

    #[msg("Asset mismatch between verified burn and requested asset_id")]
    AssetMismatch,

    // ---- Added in the Dec 2026 incident response (appended to keep codes stable) ----

    #[msg("XENCAT bridge minting is halted")]
    BridgeHalted,

    #[msg("Program data account does not belong to this program")]
    InvalidProgramData,

    #[msg("Signer is not the program upgrade authority")]
    UnauthorizedUpgradeAuthority,

    #[msg("Invalid bridge config values")]
    InvalidBridgeConfig,

    #[msg("Verified burn was recorded before the trusted cutoff")]
    StaleVerifiedBurn,

    #[msg("This burn was already minted through the legacy V2 path")]
    AlreadyMintedViaLegacyPath,

    #[msg("Amount is zero or above the per-burn cap")]
    AmountExceedsCap,

    #[msg("Minting this amount would exceed the total cap")]
    TotalCapExceeded,

    #[msg("Token account is for a different mint")]
    InvalidMint,
}
