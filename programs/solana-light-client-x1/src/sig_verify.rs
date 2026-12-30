//! Real Ed25519 signature verification via the native Ed25519 precompile.
//!
//! Background (Dec 2026 incident): earlier versions of this program only checked that a
//! signature was 64 bytes long, so all-zero "signatures" were accepted. This module
//! replaces that with cryptographic verification.
//!
//! How it works
//! ------------
//! The client places one or more `Ed25519Program` instructions in the same transaction.
//! The runtime verifies every precompile instruction before the transaction can succeed,
//! so if the transaction is executing, each signature inside a well-formed Ed25519
//! instruction is valid. This module then reads those instructions through the
//! instructions sysvar and checks that the verified (pubkey, message, signature) triples
//! are exactly the ones this program expects.
//!
//! The classic pitfall with precompile introspection is offset redirection: an
//! Ed25519 instruction may point its pubkey/message/signature at bytes in a *different*
//! instruction, so what was verified is not what the program reads. We close that by
//! accepting only signatures whose three instruction indices are `u16::MAX` ("this
//! instruction"), and by reading the bytes from that same instruction's data.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::ed25519_program;
use anchor_lang::solana_program::sysvar::instructions::load_instruction_at_checked;

use crate::errors::LightClientError;

/// Size of the Ed25519 instruction header (num_signatures: u8, padding: u8).
const HEADER_LEN: usize = 2;
/// Size of one `Ed25519SignatureOffsets` entry (7 x u16).
const OFFSETS_LEN: usize = 14;
/// "Data lives in this same Ed25519 instruction."
const CURRENT_IX: u16 = u16::MAX;

/// One signature that the runtime has verified, as read back from an Ed25519 instruction.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct VerifiedSignature {
    pub pubkey: [u8; 32],
    pub message: [u8; 32],
    pub signature: [u8; 64],
}

fn read_u16(data: &[u8], at: usize) -> Result<u16> {
    let bytes = data
        .get(at..at + 2)
        .ok_or(error!(LightClientError::InvalidEd25519Instruction))?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn slice<'a>(data: &'a [u8], offset: u16, len: usize) -> Result<&'a [u8]> {
    let start = offset as usize;
    data.get(start..start + len)
        .ok_or(error!(LightClientError::InvalidEd25519Instruction))
}

/// Parse the data of one Ed25519 precompile instruction.
///
/// Only signatures whose pubkey, message and signature all live inside this same
/// instruction (instruction index == `u16::MAX`) and whose message is exactly 32 bytes are
/// returned. Anything else makes the whole instruction unusable for this program.
pub fn parse_ed25519_instruction(data: &[u8]) -> Result<Vec<VerifiedSignature>> {
    require!(data.len() >= HEADER_LEN, LightClientError::InvalidEd25519Instruction);
    let count = data[0] as usize;
    require!(count > 0, LightClientError::InvalidEd25519Instruction);
    require!(
        data.len() >= HEADER_LEN + count * OFFSETS_LEN,
        LightClientError::InvalidEd25519Instruction
    );

    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = HEADER_LEN + i * OFFSETS_LEN;
        let signature_offset = read_u16(data, base)?;
        let signature_ix = read_u16(data, base + 2)?;
        let pubkey_offset = read_u16(data, base + 4)?;
        let pubkey_ix = read_u16(data, base + 6)?;
        let message_offset = read_u16(data, base + 8)?;
        let message_size = read_u16(data, base + 10)?;
        let message_ix = read_u16(data, base + 12)?;

        // SECURITY: refuse offsets that point into another instruction.
        require!(
            signature_ix == CURRENT_IX && pubkey_ix == CURRENT_IX && message_ix == CURRENT_IX,
            LightClientError::Ed25519OffsetRedirect
        );
        require!(message_size == 32, LightClientError::InvalidMessageSize);

        let mut sig = VerifiedSignature {
            pubkey: [0u8; 32],
            message: [0u8; 32],
            signature: [0u8; 64],
        };
        sig.pubkey.copy_from_slice(slice(data, pubkey_offset, 32)?);
        sig.message.copy_from_slice(slice(data, message_offset, 32)?);
        sig.signature.copy_from_slice(slice(data, signature_offset, 64)?);
        out.push(sig);
    }
    Ok(out)
}

/// Collect every signature verified by Ed25519 precompile instructions in this transaction.
pub fn collect_verified_signatures(instructions_sysvar: &AccountInfo) -> Result<Vec<VerifiedSignature>> {
    let count = {
        let data = instructions_sysvar.try_borrow_data()?;
        require!(data.len() >= 2, LightClientError::InvalidEd25519Instruction);
        u16::from_le_bytes([data[0], data[1]]) as usize
    };

    let mut verified = Vec::new();
    for index in 0..count {
        let ix = load_instruction_at_checked(index, instructions_sysvar)?;
        if ix.program_id == ed25519_program::ID {
            verified.extend(parse_ed25519_instruction(&ix.data)?);
        }
    }
    Ok(verified)
}

/// Require that `pubkey` signed exactly `message` with exactly `signature`, as verified
/// by an Ed25519 precompile instruction in this transaction.
pub fn require_verified(
    verified: &[VerifiedSignature],
    pubkey: &Pubkey,
    message: &[u8; 32],
    signature: &[u8; 64],
) -> Result<()> {
    let found = verified.iter().any(|v| {
        v.pubkey == pubkey.to_bytes() && v.message == *message && v.signature == *signature
    });
    require!(found, LightClientError::SignatureNotVerified);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build an Ed25519 instruction data blob the way `@solana/web3.js`
    /// `Ed25519Program.createInstructionWithPublicKey` does (one signature).
    fn build(pubkey: [u8; 32], sig: [u8; 64], msg: &[u8], indices: [u16; 3]) -> Vec<u8> {
        let pubkey_offset: u16 = (HEADER_LEN + OFFSETS_LEN) as u16;
        let sig_offset = pubkey_offset + 32;
        let msg_offset = sig_offset + 64;
        let mut d = vec![1u8, 0u8];
        for v in [
            sig_offset,
            indices[0],
            pubkey_offset,
            indices[1],
            msg_offset,
            msg.len() as u16,
            indices[2],
        ] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(&pubkey);
        d.extend_from_slice(&sig);
        d.extend_from_slice(msg);
        d
    }

    const SELF: [u16; 3] = [CURRENT_IX, CURRENT_IX, CURRENT_IX];

    #[test]
    fn parses_self_contained_signature() {
        let d = build([7u8; 32], [9u8; 64], &[5u8; 32], SELF);
        let v = parse_ed25519_instruction(&d).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].pubkey, [7u8; 32]);
        assert_eq!(v[0].signature, [9u8; 64]);
        assert_eq!(v[0].message, [5u8; 32]);
    }

    #[test]
    fn rejects_offset_redirect_to_other_instruction() {
        for indices in [[0, CURRENT_IX, CURRENT_IX], [CURRENT_IX, 1, CURRENT_IX], [CURRENT_IX, CURRENT_IX, 2]] {
            let d = build([7u8; 32], [9u8; 64], &[5u8; 32], indices);
            assert!(parse_ed25519_instruction(&d).is_err());
        }
    }

    #[test]
    fn rejects_wrong_message_size() {
        let d = build([7u8; 32], [9u8; 64], &[5u8; 31], SELF);
        assert!(parse_ed25519_instruction(&d).is_err());
    }

    #[test]
    fn rejects_truncated_and_empty() {
        assert!(parse_ed25519_instruction(&[]).is_err());
        assert!(parse_ed25519_instruction(&[0u8, 0u8]).is_err());
        let mut d = build([7u8; 32], [9u8; 64], &[5u8; 32], SELF);
        d.truncate(d.len() - 1);
        assert!(parse_ed25519_instruction(&d).is_err());
    }

    #[test]
    fn require_verified_matches_exact_triple_only() {
        let pk = Pubkey::new_from_array([7u8; 32]);
        let v = vec![VerifiedSignature { pubkey: [7u8; 32], message: [5u8; 32], signature: [9u8; 64] }];
        assert!(require_verified(&v, &pk, &[5u8; 32], &[9u8; 64]).is_ok());
        // wrong message, wrong signature, wrong signer, zero signature
        assert!(require_verified(&v, &pk, &[6u8; 32], &[9u8; 64]).is_err());
        assert!(require_verified(&v, &pk, &[5u8; 32], &[8u8; 64]).is_err());
        assert!(require_verified(&v, &Pubkey::new_from_array([1u8; 32]), &[5u8; 32], &[9u8; 64]).is_err());
        assert!(require_verified(&v, &pk, &[5u8; 32], &[0u8; 64]).is_err());
        // nothing verified in the transaction at all (the Dec 2026 attack)
        assert!(require_verified(&[], &pk, &[5u8; 32], &[0u8; 64]).is_err());
    }
}
