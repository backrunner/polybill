import { createWebSecretCrypto } from "@polybill/licensing";
import type { WorkerEnv } from "./bindings.js";

export function licensingCrypto(env: WorkerEnv) {
  return createWebSecretCrypto({
    digestKey: decodeKey(env.POLYBILL_DIGEST_KEY, "POLYBILL_DIGEST_KEY"),
    activeEncryptionKeyId: "worker-v1",
    encryptionKeys: {
      "worker-v1": decodeKey(env.POLYBILL_ENCRYPTION_KEY, "POLYBILL_ENCRYPTION_KEY"),
    },
  });
}

export async function redemptionShard(env: WorkerEnv, code: string): Promise<string> {
  const normalized = code.replaceAll("-", "").trim().toUpperCase();
  return licensingCrypto(env).digest(normalized);
}

function decodeKey(value: string, name: string): Uint8Array {
  let decoded: Uint8Array;
  try {
    decoded = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new TypeError(`${name} must be base64 encoded`);
  }
  if (decoded.byteLength !== 32) throw new TypeError(`${name} must decode to 32 bytes`);
  return decoded;
}
