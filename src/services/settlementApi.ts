/**
 * Live API client for https://commiss.onrender.com/
 *
 * Set VITE_API_BASE_URL to the public ledger API origin only.
 * Never put ADMIN_PIN, SETTLEMENT_WEBHOOK_SECRET, or DATABASE_URL in VITE_* vars.
 */

export type CommissionStatus = "PENDING" | "BATCHED" | "PAID" | "FAILED";
export type FlowType = "DEPOSIT" | "WITHDRAWAL";
export type BatchStatus = "QUEUED" | "PROCESSING" | "PAID" | "FAILED" | "CANCELLED";

const baseUrl = (
  (typeof import.meta !== "undefined" &&
    // @ts-expect-error Vite env is injected at build time
    import.meta.env?.VITE_API_BASE_URL) ||
  (typeof process !== "undefined" ? process.env.VITE_API_BASE_URL : "") ||
  ""
).replace(/\/$/, "");

export function isLiveApiConfigured(): boolean {
  return Boolean(baseUrl);
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!baseUrl) {
    throw new Error("VITE_API_BASE_URL is not set — staying in demo mode");
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string })?.error || `HTTP ${res.status}`);
  }
  return data as T;
}

export function getOverview() {
  return api<Record<string, unknown>>("/api/overview");
}

export function listCommissions(params: {
  status?: CommissionStatus;
  type?: FlowType;
  search?: string;
  limit?: number;
} = {}) {
  const q = new URLSearchParams();
  if (params.status) q.set("status", params.status);
  if (params.type) q.set("type", params.type);
  if (params.search) q.set("search", params.search);
  if (params.limit) q.set("limit", String(params.limit));
  const qs = q.toString();
  return api<{ items: unknown[] }>(`/api/commissions${qs ? `?${qs}` : ""}`);
}

/** Alias used by the hosted commiss dashboard live mode */
export function listTransactions(params?: {
  status?: CommissionStatus;
  type?: FlowType;
  search?: string;
  limit?: number;
}) {
  const q = new URLSearchParams();
  if (params?.status) q.set("status", params.status);
  if (params?.type) q.set("type", params.type);
  if (params?.search) q.set("search", params.search);
  if (params?.limit) q.set("limit", String(params.limit));
  const qs = q.toString();
  return api<{ items: unknown[] }>(`/api/transactions${qs ? `?${qs}` : ""}`);
}

export function listBatches(limit = 50) {
  return api<{ items: unknown[] }>(`/api/batches?limit=${limit}`);
}

export function requestManualWithdrawal(input: {
  pin: string;
  note?: string;
  destination?: "primary" | "backup";
  amount_tzs?: number;
  amount?: number;
  /** Optional one-off phone override (07… / 255… / +255…) */
  phone?: string;
  account_ref?: string;
}) {
  return api("/api/batches/manual", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function settleBatch(
  code: string,
  input: {
    pin: string;
    outcome: "PAID" | "FAILED";
    failure_reason?: string;
    /** Required when outcome is PAID */
    payment_ref?: string;
    reference?: string;
  },
) {
  return api(`/api/batches/${encodeURIComponent(code)}/settle`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updatePayoutSettings(input: {
  pin: string;
  primary?: {
    rail?: string;
    provider?: string;
    account_ref?: string;
    account_name?: string;
  };
  backup?: {
    rail?: string;
    provider?: string;
    account_ref?: string;
    account_name?: string;
  };
  max_single_payout_tzs?: number;
  min_withdraw_tzs?: number;
  deposit_rate_pct?: number;
  withdrawal_rate_pct?: number;
  auto_batch_enabled?: boolean;
  schedule_cron?: string;
}) {
  return api("/api/settings", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function getPayoutSettings() {
  return api<{ settings: unknown }>("/api/settings");
}

export function verifyPin(pin: string) {
  return api<{ ok: boolean }>("/api/auth/verify-pin", {
    method: "POST",
    body: JSON.stringify({ pin }),
  });
}
