#!/usr/bin/env node
/**
 * Smoke test against a running commis-ledger-api.
 * Usage:
 *   BASE_URL=http://127.0.0.1:4317 SETTLEMENT_WEBHOOK_SECRET=... ADMIN_PIN=... node scripts/smoke.js
 */
const crypto = require("crypto");

const base = (process.env.BASE_URL || "http://127.0.0.1:4317").replace(/\/$/, "");
const secret = process.env.SETTLEMENT_WEBHOOK_SECRET || "dev-settlement-secret-change-me";
const pin = process.env.ADMIN_PIN || "0000";

async function req(method, path, { body, headers } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(headers || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function main() {
  const health = await req("GET", "/health");
  console.log("health", health.status, health.json);

  const orderRef = `SMOKE-${Date.now()}`;
  const payload = {
    order_ref: orderRef,
    transaction_id: `TX-${Date.now()}`,
    type: "DEPOSIT",
    amount_tzs: 500,
    status: "COMPLETED",
    is_test: false,
    gateway: "PALMPESA",
    msisdn: "255700000001",
  };
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", secret).update(raw).digest("hex");

  const wh = await fetch(`${base}/api/webhooks/settlement`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": signature,
    },
    body: raw,
  });
  console.log("webhook", wh.status, await wh.json());

  const overview = await req("GET", "/api/overview");
  console.log("overview", overview.status, overview.json);

  console.log("smoke done");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
