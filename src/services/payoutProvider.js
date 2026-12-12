/**
 * Mode B payout initiator.
 *
 * Default (no PAYOUT_PROVIDER_URL): queue the batch for manual/operator send
 *   → status QUEUED.
 *
 * Optional HTTP provider: POST JSON payout request → status PROCESSING until
 * callback/operator settles to PAID or FAILED.
 *
 * Never embeds secrets; reads PAYOUT_PROVIDER_URL / PAYOUT_PROVIDER_KEY from env.
 */

const { config } = require("../config");

/**
 * @param {{
 *   code: string,
 *   amount_tzs: number,
 *   msisdn: string,
 *   provider: string,
 *   account_name?: string,
 *   note?: string,
 * }} batch
 */
async function initiatePayout(batch) {
  const url = (config.payoutProviderUrl || "").replace(/\/$/, "");
  if (!url) {
    return {
      mode: "manual",
      status: "QUEUED",
      provider_ref: null,
      message: "Queued for manual mobile-money payout",
    };
  }

  const endpoint = `${url}/payouts`;
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (config.payoutProviderKey) {
    headers.Authorization = `Bearer ${config.payoutProviderKey}`;
  }

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        external_id: batch.code,
        amount_tzs: batch.amount_tzs,
        currency: "TZS",
        msisdn: batch.msisdn,
        provider: batch.provider,
        account_name: batch.account_name || "",
        note: batch.note || "",
      }),
    });
  } catch (e) {
    const err = new Error(
      `Payout provider unreachable: ${e.message || "network error"}`,
    );
    err.status = 502;
    throw err;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      data.error || data.message || `Payout provider error (${res.status})`,
    );
    err.status = 502;
    throw err;
  }

  return {
    mode: "provider",
    status: "PROCESSING",
    provider_ref: data.provider_ref || data.id || data.reference || null,
    message: data.message || "Payout submitted to provider",
  };
}

module.exports = { initiatePayout };
