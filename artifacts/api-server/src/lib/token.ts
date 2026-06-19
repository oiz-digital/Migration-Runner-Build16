import crypto from "crypto";

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function generateOtpCode(digits = 6): string {
  const max = Math.pow(10, digits);
  const min = Math.pow(10, digits - 1);
  return String(crypto.randomInt(min, max));
}

export function generateUid(): string {
  return crypto.randomBytes(6).toString("hex").toUpperCase();
}

export function generateReferralCode(): string {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

export function generateApiKeyId(): string {
  return "zbx_" + crypto.randomBytes(12).toString("hex");
}

export function generateApiSecret(): string {
  return crypto.randomBytes(24).toString("hex");
}
