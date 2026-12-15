//! A "candidate upgrade" of SPL Memo, used to demo Fly.
//!
//! Same contract as Memo v3 (every account must sign, data must be UTF-8, logs the memo),
//! with two changes a reviewer might wave through:
//!   1. the "Signed by <key>" log lines are dropped (a log-only change), and
//!   2. memos longer than 64 bytes are rejected (a breaking change for real users).
//! Fly replays mainnet memo transactions against this build and reports both.

use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, msg, program_error::ProgramError,
    pubkey::Pubkey,
};

const MAX_MEMO_LEN: usize = 64;

entrypoint!(process_instruction);

pub fn process_instruction(_program_id: &Pubkey, accounts: &[AccountInfo], input: &[u8]) -> ProgramResult {
    if accounts.iter().any(|a| !a.is_signer) {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let memo = core::str::from_utf8(input).map_err(|_| ProgramError::InvalidInstructionData)?;
    if memo.len() > MAX_MEMO_LEN {
        msg!("Memo too long: {} > {}", memo.len(), MAX_MEMO_LEN);
        return Err(ProgramError::InvalidInstructionData);
    }
    msg!("Memo (len {}): {:?}", memo.len(), memo);
    Ok(())
}
