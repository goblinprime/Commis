/**
 * Tanzania mobile-money MSISDN helpers for Mode B payouts.
 * Accepts 07…/06…, 255…, +255… (spaces/dashes ok) → stores/sends 255XXXXXXXXX.
 */

const PROVIDER_PREFIXES = {
  HALOPESA: ["61", "62"],
  TIGO_PESA: ["65", "67", "71", "77"],
  MPESA: ["66", "74", "75", "76", "79"],
  AIRTEL_MONEY: ["68", "69", "78"],
};

const PROVIDER_LABELS = {
  MPESA: "M-Pesa",
  TIGO_PESA: "Mixx by Yas",
  AIRTEL_MONEY: "Airtel Money",
  HALOPESA: "Halotel",
};

const PROVIDER_ALIASES = {
  MPESA: "MPESA",
  "M-PESA": "MPESA",
  MPESA_VODACOM: "MPESA",
  VODACOM: "MPESA",
  TIGO_PESA: "TIGO_PESA",
  TIGO: "TIGO_PESA",
  MIXX: "TIGO_PESA",
  "MIXX BY YAS": "TIGO_PESA",
  YAS: "TIGO_PESA",
  AIRTEL_MONEY: "AIRTEL_MONEY",
  AIRTEL: "AIRTEL_MONEY",
  HALOPESA: "HALOPESA",
  HALOTEL: "HALOPESA",
  HALO: "HALOPESA",
};

function digitsOnly(raw) {
  return String(raw || "").replace(/\D/g, "");
}

/** Local 0… / bare 9-digit / +255… → 255XXXXXXXXX. Empty input → "". */
function normalizeTanzaniaMsisdn(raw) {
  const digits = digitsOnly(raw);
  if (!digits) return "";
  if (digits.startsWith("255") && digits.length >= 12) return digits.slice(0, 12);
  if (digits.startsWith("0") && digits.length >= 10) return `255${digits.slice(1, 10)}`;
  if (digits.length === 9) return `255${digits}`;
  if (digits.startsWith("255")) return digits;
  return digits;
}

/** Valid TZ mobile wallet: exactly 255 + 9 subscriber digits (12 total). */
function isValidTanzaniaMsisdn(raw) {
  const msisdn = normalizeTanzaniaMsisdn(raw);
  if (!/^255\d{9}$/.test(msisdn)) return false;
  const local = msisdn.slice(3);
  return /^[67]\d{8}$/.test(local);
}

function tanzaniaLocalSubscriber(raw) {
  const msisdn = normalizeTanzaniaMsisdn(raw);
  if (msisdn.startsWith("255") && msisdn.length >= 5) return msisdn.slice(3);
  if (msisdn.startsWith("0") && msisdn.length >= 3) return msisdn.slice(1);
  return msisdn;
}

function detectTanzaniaMobileProvider(raw) {
  const local = tanzaniaLocalSubscriber(raw);
  if (local.length < 2) return null;
  let best = null;
  for (const [provider, prefixes] of Object.entries(PROVIDER_PREFIXES)) {
    for (const prefix of prefixes) {
      if (local.startsWith(prefix) && (!best || prefix.length > best.len)) {
        best = { provider, len: prefix.length };
      }
    }
  }
  return best?.provider || null;
}

function canonicalizeProvider(raw) {
  const key = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
  if (!key) return null;
  if (PROVIDER_ALIASES[key]) return PROVIDER_ALIASES[key];
  const compact = key.replace(/[\s_-]+/g, "_");
  if (PROVIDER_ALIASES[compact]) return PROVIDER_ALIASES[compact];
  const spaced = key.replace(/_/g, " ");
  if (PROVIDER_ALIASES[spaced]) return PROVIDER_ALIASES[spaced];
  return null;
}

function providerLabel(code) {
  const c = canonicalizeProvider(code) || code;
  return PROVIDER_LABELS[c] || String(code || "Mobile money");
}

/**
 * Normalize + validate phone for payout. Aligns network to NDC when possible.
 * @returns {{ msisdn: string, provider: string, providerLabel: string, detected: string|null }}
 */
function resolvePayoutDestination({ phone, provider } = {}) {
  const trimmed = String(phone || "").trim();
  if (!trimmed) {
    const err = new Error("Phone number is required");
    err.status = 400;
    err.code = "PHONE_REQUIRED";
    throw err;
  }

  const msisdn = normalizeTanzaniaMsisdn(trimmed);
  if (!isValidTanzaniaMsisdn(msisdn)) {
    const err = new Error(
      "Enter a valid Tanzania mobile number (07XXXXXXXX, 06XXXXXXXX, 255…, or +255…)",
    );
    err.status = 400;
    err.code = "PHONE_INVALID";
    throw err;
  }

  const detected = detectTanzaniaMobileProvider(msisdn);
  const requested = canonicalizeProvider(provider);
  const resolved = detected || requested || "MPESA";

  return {
    msisdn,
    provider: resolved,
    providerLabel: providerLabel(resolved),
    detected,
  };
}

module.exports = {
  normalizeTanzaniaMsisdn,
  isValidTanzaniaMsisdn,
  detectTanzaniaMobileProvider,
  canonicalizeProvider,
  providerLabel,
  resolvePayoutDestination,
  PROVIDER_LABELS,
};
