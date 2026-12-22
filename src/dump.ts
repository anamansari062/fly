/** Fetch a program's deployed ELF from chain state. */
import { getBase58Decoder } from "@solana/kit";
import type { StateProvider } from "./state.js";
import { trimElf } from "./fixture.js";
import { LOADER_UPGRADEABLE, LOADER_V1, LOADER_V2, LOADER_V4 } from "./capture.js";

export async function dumpProgram(state: StateProvider, programId: string, slot: number, signal?: AbortSignal): Promise<Uint8Array> {
  const elf = trimElf(await rawProgram(state, programId, slot, signal));
  if (elf.length === 0) throw new Error(`${programId}: extracted ELF is empty (program closed or truncated?)`);
  return elf;
}

async function rawProgram(state: StateProvider, programId: string, slot: number, signal?: AbortSignal): Promise<Uint8Array> {
  const acct = (await state.getAccounts([programId], slot, signal)).get(programId);
  if (!acct) throw new Error(`${programId} does not exist${slot ? ` before slot ${slot}` : ""}`);
  if (!acct.executable) throw new Error(`${programId} is not an executable program account`);
  switch (acct.owner) {
    case LOADER_UPGRADEABLE: {
      if (acct.data.length < 36 || acct.data[0] !== 2) {
        throw new Error(`${programId}: invalid upgradeable program account data`);
      }
      const pd = getBase58Decoder().decode(acct.data.subarray(4, 36));
      const pdAcct = (await state.getAccounts([pd], slot, signal)).get(pd);
      if (!pdAcct) throw new Error(`programdata account ${pd} missing (program closed?)`);
      if (pdAcct.data.length < 45) throw new Error(`programdata account ${pd} data is truncated (${pdAcct.data.length} bytes)`);
      const raw = pdAcct.data.subarray(45);
      if (raw.length === 0) throw new Error(`programdata account ${pd} contains no ELF bytes`);
      return raw;
    }
    case LOADER_V4:
      if (acct.data.length < 48) throw new Error(`${programId}: loader v4 account data is truncated (${acct.data.length} bytes)`);
      return acct.data.subarray(48);
    case LOADER_V2:
    case LOADER_V1:
      return acct.data;
    default:
      throw new Error(`${programId} is owned by ${acct.owner}, not a BPF loader (builtin program?)`);
  }
}
