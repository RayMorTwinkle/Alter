import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

export { modelProxyPath } from "../../core/src/model-upstream.ts";

export function instanceModelToken(secret: string, userId: string) {
  const signature = createHmac("sha256", secret).update("model-proxy:instance:" + userId).digest("base64url");
  return `instance.${userId}.${signature}`;
}

export function ownModelKeys(secret: string, scope = "model-proxy:own-key") {
  const key = createHmac("sha256", secret).update(scope).digest();
  return {
    encrypt(userId: string, plaintext: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(userId));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    decrypt(userId: string, payload: string) {
      const bytes = Buffer.from(payload, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)).setAAD(Buffer.from(userId));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}
