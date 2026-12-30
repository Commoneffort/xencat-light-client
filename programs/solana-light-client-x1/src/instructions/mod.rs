pub mod initialize;
pub mod initialize_validator_set;
pub mod update_validator_set;
pub mod submit_burn_attestation;
pub mod submit_burn_attestation_v3;  // Asset-aware attestation
pub mod reset_validator_set;  // Upgrade-authority recovery (Dec 2026 incident)
// Legacy modules - keeping for reference
// pub mod verify_proof;
// pub mod update_validators;
// pub mod rotate_validator_config;
// pub mod submit_proof;

pub use initialize::*;
pub use initialize_validator_set::*;
pub use update_validator_set::*;
pub use submit_burn_attestation::*;
pub use submit_burn_attestation_v3::*;  // Asset-aware attestation
pub use reset_validator_set::*;
