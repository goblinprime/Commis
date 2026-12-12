const express = require("express");
const { assertAdminPin, verifyWebhookSignature } = require("./security");
const ledger = require("./services/ledger");

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function createRouter() {
  const router = express.Router();

  router.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "commis-ledger-api", ts: new Date().toISOString() });
  });

  // Hotspot → ledger webhook (raw body for HMAC)
  router.post(
    "/api/webhooks/settlement",
    express.raw({ type: "*/*", limit: "1mb" }),
    asyncHandler(async (req, res) => {
      const raw =
        Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));
      const signature =
        req.get("X-Signature") ||
        req.get("x-signature") ||
        req.get("X-Hub-Signature-256");
      if (!verifyWebhookSignature(raw, signature)) {
        return res.status(401).json({ error: "Invalid webhook signature" });
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return res.status(400).json({ error: "Invalid JSON body" });
      }
      const result = await ledger.upsertGatewayTransaction(payload);
      return res.status(202).json({
        ok: true,
        transaction: result.transaction,
        commission: result.commission,
      });
    }),
  );

  // Provider callback: PROCESSING/QUEUED → PAID | FAILED (raw body for HMAC)
  router.post(
    "/api/webhooks/payout",
    express.raw({ type: "*/*", limit: "1mb" }),
    asyncHandler(async (req, res) => {
      const raw =
        Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(
              typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}),
            );
      const signature =
        req.get("X-Signature") ||
        req.get("x-signature") ||
        req.get("X-Hub-Signature-256");
      if (!verifyWebhookSignature(raw, signature)) {
        return res.status(401).json({ error: "Invalid webhook signature" });
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return res.status(400).json({ error: "Invalid JSON body" });
      }
      const code = payload.code || payload.external_id || payload.batch_code;
      if (!code) return res.status(400).json({ error: "code is required" });
      const outcome = String(payload.outcome || payload.status || "").toUpperCase();
      if (outcome !== "PAID" && outcome !== "FAILED") {
        return res.status(400).json({ error: "outcome must be PAID or FAILED" });
      }
      const result = await ledger.settleBatch(code, {
        outcome,
        payment_ref: payload.payment_ref || payload.reference,
        failure_reason: payload.failure_reason || payload.reason,
      });
      return res.json(result);
    }),
  );

  // JSON body for the rest
  router.use(express.json({ limit: "1mb" }));

  router.get(
    "/api/overview",
    asyncHandler(async (_req, res) => {
      res.json(await ledger.getOverview());
    }),
  );

  router.get(
    "/api/commissions",
    asyncHandler(async (req, res) => {
      const rows = await ledger.listCommissions({
        status: req.query.status,
        type: req.query.type,
        search: req.query.search,
        limit: req.query.limit,
      });
      res.json({ items: rows });
    }),
  );

  // Alias expected by commiss.onrender.com live mode
  router.get(
    "/api/transactions",
    asyncHandler(async (req, res) => {
      const rows = await ledger.listCommissions({
        status: req.query.status,
        type: req.query.type,
        search: req.query.search,
        limit: req.query.limit,
      });
      res.json({
        items: rows.map((r) => ({
          order_ref: r.order_ref,
          gateway_tx_id: r.gateway_tx_id,
          type: r.flow_type,
          gross: Number(r.gross_tzs),
          commission: Number(r.commission_tzs),
          rate: Number(r.rate_pct),
          cs: r.payout_status,
          batch: r.payout_batch_id,
          gateway_status: r.gateway_status,
          msisdn: r.msisdn,
          ts: r.created_at,
        })),
      });
    }),
  );

  router.get(
    "/api/batches",
    asyncHandler(async (req, res) => {
      const rows = await ledger.listBatches(req.query.limit);
      res.json({ items: rows });
    }),
  );

  function withdrawalBody(req) {
    return {
      kind: "MANUAL_NOW",
      note: req.body?.note,
      destination: req.body?.destination || "primary",
      amount_tzs: req.body?.amount_tzs ?? req.body?.amount,
      phone: req.body?.phone || req.body?.msisdn || null,
      account_ref: req.body?.account_ref || null,
    };
  }

  router.post(
    "/api/withdrawals/request",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const result = await ledger.createWithdrawalBatch(withdrawalBody(req));
      res.status(201).json(result);
    }),
  );

  // Alias: POST /api/batches/manual
  router.post(
    "/api/batches/manual",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const result = await ledger.createWithdrawalBatch(withdrawalBody(req));
      res.status(201).json(result);
    }),
  );

  router.post(
    "/api/withdrawals/:id/settle",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const result = await ledger.settleBatch(req.params.id, {
        outcome: req.body?.outcome || req.body?.status,
        failure_reason: req.body?.failure_reason,
        payment_ref: req.body?.payment_ref || req.body?.reference,
        reference: req.body?.reference,
      });
      res.json(result);
    }),
  );

  // Alias: POST /api/batches/:code/settle
  router.post(
    "/api/batches/:code/settle",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const result = await ledger.settleBatch(req.params.code, {
        outcome: req.body?.outcome || req.body?.status,
        failure_reason: req.body?.failure_reason,
        payment_ref: req.body?.payment_ref || req.body?.reference,
        reference: req.body?.reference,
      });
      res.json(result);
    }),
  );

  router.put(
    "/api/settings/payout",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const { pin, admin_pin, ...patch } = req.body || {};
      const settings = await ledger.updateSettings(patch);
      res.json({ settings });
    }),
  );

  // Alias: PUT /api/settings
  router.put(
    "/api/settings",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      const { pin, admin_pin, ...patch } = req.body || {};
      const settings = await ledger.updateSettings(patch);
      res.json({ settings });
    }),
  );

  router.get(
    "/api/settings",
    asyncHandler(async (_req, res) => {
      res.json({ settings: await ledger.getSettings() });
    }),
  );

  // Dashboard unlock — verify ADMIN_PIN without changing data.
  router.post(
    "/api/auth/verify-pin",
    asyncHandler(async (req, res) => {
      assertAdminPin(req.body?.pin || req.body?.admin_pin);
      res.json({ ok: true });
    }),
  );

  return router;
}

module.exports = { createRouter };
