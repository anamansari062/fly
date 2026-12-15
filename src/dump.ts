/** Fetch a program's deployed ELF from chain state. */
import { getBase58Decoder } from "@solana/kit";
import type { StateProvider } from "./state.js";
import { trimElf } from "./fixture.js";
import { LOADER_UPGRADEABLE, LOADER_V1, LOADER_V2, LOADER_V4 } from "./capture.js";

export async function dumpProgram(state: StateProvider, programId: string, slot: number): Promise<Uint8Array> {
  return trimElf(await rawProgram(state, programId, slot));
}

async function rawProgram(state: StateProvider, programId: string, slot: number): Promise<Uint8Array> {
  const acct = (await state.getAccounts([programId], slot)).get(programId);
  if (!acct) throw new Error(`${programId} does not exist${slot ? ` before slot ${slot}` : ""}`);
  if (!acct.executable) throw new Error(`${programId} is not an executable program account`);
  switch (acct.owner) {
    case LOADER_UPGRADEABLE: {
      const pd = getBase58Decoder().decode(acct.data.subarray(4, 36));
      const pdAcct = (await state.getAccounts([pd], slot)).get(pd);
      if (!pdAcct) throw new Error(`programdata account ${pd} missing (program closed?)`);
      return pdAcct.data.subarray(45);
    }
    case LOADER_V4:
      return acct.data.subarray(48);
    case LOADER_V2:
    case LOADER_V1:
      return acct.data;
    default:
      throw new Error(`${programId} is owned by ${acct.owner}, not a BPF loader (builtin program?)`);
  }
}
