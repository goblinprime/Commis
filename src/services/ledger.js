const { query, withTransaction } = require("../db");
const { config } = require("../config");
const { v4: uuid } = require("uuid");
const {
  resolvePayoutDestination,
  canonicalizeProvider,
  providerLabel,
} = require("./phone");
const { initiatePayout } = require("./payoutProvider");

/** Live commission rates (DB settings override env defaults). */
let liveRates = {
  deposit: config.depositRatePct,
  withdrawal: config.withdrawalRatePct,
};

function money(n) {
  return Number(Number(n || 0).toFixed(2));
}

function rateFor(flowType) {
  return flowType === "WITHDRAWAL" ? liveRates.withdrawal : liveRates.deposit;
}

function syncLiveRates(row) {
  if (!row) return;
  if (row.deposit_rate_pct != null && Number.isFinite(Number(row.deposit_rate_pct))) {
    liveRates.deposit = Number(row.deposit_rate_pct);
  }
  if (
    row.withdrawal_rate_pct != null &&
    Number.isFinite(Number(row.withdrawal_rate_pct))
  ) {
    liveRates.withdrawal = Number(row.withdrawal_rate_pct);
  }
}

async function ensureRateColumns() {
  await query(
    `ALTER TABLE developer_payout_settings
       ADD COLUMN IF NOT EXISTS deposit_rate_pct NUMERIC(8, 4) NOT NULL DEFAULT 5`,
  );
  await query(
    `ALTER TABLE developer_payout_settings
       ADD COLUMN IF NOT EXISTS withdrawal_rate_pct NUMERIC(8, 4) NOT NULL DEFAULT 0`,
  );
  await query(
    `ALTER TABLE payout_batches
       ADD COLUMN IF NOT EXISTS payment_ref TEXT`,
  );
  // Commissions stay AVAILABLE until manual withdraw (no 12h auto queue).
  await query(
    `UPDATE developer_payout_settings
     SET auto_batch_enabled = $1, updated_at = NOW()
     WHERE id = 1`,
    [Boolean(config.autoBatchEnabled)],
  );
  const row = await query(`SELECT * FROM developer_payout_settings WHERE id = 1`);
  if (row.rows[0]) {
    syncLiveRates(row.rows[0]);
  } else {
    liveRates = {
      deposit: config.depositRatePct,
      withdrawal: config.withdrawalRatePct,
    };
  }
}

function normalizeFlow(type) {
  const t = String(type || "DEPOSIT").toUpperCase();
  return t === "WITHDRAWAL" ? "WITHDRAWAL" : "DEPOSIT";
}

function normalizeGatewayStatus(status) {
  const s = String(status || "").toUpperCase();
  if (s === "COMPLETED" || s === "SUCCESS" || s === "PAID") return "COMPLETED";
  if (s === "FAILED" || s === "CANCELLED" || s === "EXPIRED") return "FAILED";
  return "PENDING";
}

async function upsertGatewayTransaction(payload) {
  const orderRef = String(payload.order_ref || payload.orderRef || "").trim();
  const transactionId = String(
    payload.transaction_id || payload.transactionId || payload.gateway_tx_id || "",
  ).trim();
  if (!orderRef || !transactionId) {
    const err = new Error("order_ref and transaction_id are required");
    err.status = 400;
    throw err;
  }

  const flowType = normalizeFlow(payload.type || payload.flow_type);
  const amount = money(payload.amount_tzs ?? payload.amountTzs ?? payload.amount);
  const status = normalizeGatewayStatus(payload.status);
  const isTest = Boolean(payload.is_test ?? payload.isTest ?? false);
  const occurredAt =
    payload.occurred_at || payload.occurredAt || payload.paid_at || new Date().toISOString();

  const upsert = await query(
    `INSERT INTO transactions (
       order_ref, transaction_id, flow_type, amount_tzs, status, is_test,
       gateway, msisdn, merchant_id, raw_payload, occurred_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,NOW())
     ON CONFLICT (order_ref) DO UPDATE SET
       transaction_id = EXCLUDED.transaction_id,
       flow_type = EXCLUDED.flow_type,
       amount_tzs = EXCLUDED.amount_tzs,
       status = EXCLUDED.status,
       is_test = EXCLUDED.is_test,
       gateway = COALESCE(EXCLUDED.gateway, transactions.gateway),
       msisdn = COALESCE(EXCLUDED.msisdn, transactions.msisdn),
       merchant_id = COALESCE(EXCLUDED.merchant_id, transactions.merchant_id),
       raw_payload = EXCLUDED.raw_payload,
       occurred_at = EXCLUDED.occurred_at,
       updated_at = NOW()
     RETURNING *`,
    [
      orderRef,
      transactionId,
      flowType,
      amount,
      status,
      isTest,
      payload.gateway || null,
      payload.msisdn || null,
      payload.merchant_id || payload.merchantId || null,
      JSON.stringify(payload),
      occurredAt,
    ],
  );

  const tx = upsert.rows[0];
  let commission = null;

  if (tx.status === "COMPLETED" && tx.is_test === false) {
    const rate = rateFor(tx.flow_type);
    const commissionTzs = money((Number(tx.amount_tzs) * rate) / 100);
    if (commissionTzs > 0) {
      const inserted = await query(
        `INSERT INTO dev_commissions (
           transaction_id, order_ref, gateway_tx_id, flow_type,
           gross_tzs, rate_pct, commission_tzs, payout_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING')
         ON CONFLICT (order_ref) DO UPDATE SET
           gateway_tx_id = EXCLUDED.gateway_tx_id,
           flow_type = EXCLUDED.flow_type,
           gross_tzs = EXCLUDED.gross_tzs,
           rate_pct = EXCLUDED.rate_pct,
           commission_tzs = EXCLUDED.commission_tzs,
           updated_at = NOW()
         WHERE dev_commissions.payout_status = 'PENDING'
         RETURNING *`,
        [
          tx.id,
          tx.order_ref,
          tx.transaction_id,
          tx.flow_type,
          tx.amount_tzs,
          rate,
          commissionTzs,
        ],
      );
      commission = inserted.rows[0] || null;
      if (!commission) {
        const existing = await query(
          `SELECT * FROM dev_commissions WHERE order_ref = $1`,
          [tx.order_ref],
        );
        commission = existing.rows[0] || null;
      }
    }
  }

  return { transaction: tx, commission };
}

async function getOverview() {
  const [balances, window24, window30, inflight, settings] = await Promise.all([
    query(`
      SELECT
        COALESCE(SUM(commission_tzs) FILTER (WHERE payout_status = 'PENDING'), 0) AS pending,
        COALESCE(SUM(commission_tzs) FILTER (WHERE payout_status = 'BATCHED'), 0) AS batched,
        COALESCE(SUM(commission_tzs) FILTER (WHERE payout_status = 'PAID'), 0) AS paid,
        COUNT(*) FILTER (WHERE payout_status = 'PENDING') AS pending_count,
        COUNT(*) FILTER (WHERE payout_status = 'BATCHED') AS batched_count
      FROM dev_commissions
    `),
    query(`
      SELECT COALESCE(SUM(commission_tzs), 0) AS total
      FROM dev_commissions
      WHERE created_at >= NOW() - INTERVAL '24 hours'
    `),
    query(`
      SELECT COALESCE(SUM(commission_tzs), 0) AS total
      FROM dev_commissions
      WHERE created_at >= NOW() - INTERVAL '30 days'
    `),
    query(`
      SELECT
        COALESCE(SUM(amount_tzs) FILTER (WHERE status = 'PENDING'), 0) AS pending_volume,
        COUNT(*) FILTER (WHERE status = 'PENDING') AS pending_count,
        COALESCE(SUM(amount_tzs) FILTER (WHERE status = 'COMPLETED' AND is_test = false), 0) AS completed_volume_30d
      FROM transactions
      WHERE is_test = false
        AND occurred_at >= NOW() - INTERVAL '30 days'
    `),
    query(`SELECT * FROM developer_payout_settings WHERE id = 1`),
  ]);

  const b = balances.rows[0];
  const s = settings.rows[0];

  return {
    available_balance_tzs: money(b.pending),
    queued_balance_tzs: money(b.batched),
    paid_total_tzs: money(b.paid),
    pending_entries: Number(b.pending_count),
    batched_entries: Number(b.batched_count),
    commission_24h_tzs: money(window24.rows[0].total),
    commission_30d_tzs: money(window30.rows[0].total),
    gateway_pending_volume_tzs: money(inflight.rows[0].pending_volume),
    gateway_pending_count: Number(inflight.rows[0].pending_count),
    gateway_completed_volume_30d_tzs: money(inflight.rows[0].completed_volume_30d),
    payout_settings: publicSettings(s),
  };
}

function publicSettings(row) {
  if (!row) return null;
  syncLiveRates(row);
  return {
    primary: {
      rail: row.primary_rail,
      provider: row.primary_provider,
      account_ref: row.primary_account_ref,
      account_name: row.primary_account_name,
    },
    backup: {
      rail: row.backup_rail,
      provider: row.backup_provider,
      account_ref: row.backup_account_ref,
      account_name: row.backup_account_name,
    },
    max_single_payout_tzs: money(row.max_single_payout_tzs),
    min_withdraw_tzs: money(row.min_withdraw_tzs),
    deposit_rate_pct: Number(row.deposit_rate_pct ?? liveRates.deposit),
    withdrawal_rate_pct: Number(row.withdrawal_rate_pct ?? liveRates.withdrawal),
    auto_batch_enabled: row.auto_batch_enabled,
    schedule_cron: row.schedule_cron,
    updated_at: row.updated_at,
  };
}

async function listCommissions({ status, type, search, limit = 50 } = {}) {
  const clauses = [];
  const params = [];
  if (status) {
    params.push(String(status).toUpperCase());
    clauses.push(`c.payout_status = $${params.length}`);
  }
  if (type) {
    params.push(normalizeFlow(type));
    clauses.push(`c.flow_type = $${params.length}`);
  }
  if (search) {
    params.push(`%${String(search).trim()}%`);
    clauses.push(
      `(c.order_ref ILIKE $${params.length} OR c.gateway_tx_id ILIKE $${params.length})`,
    );
  }
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  params.push(lim);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const result = await query(
    `SELECT c.*, t.msisdn, t.gateway, t.status AS gateway_status, t.is_test
     FROM dev_commissions c
     JOIN transactions t ON t.id = c.transaction_id
     ${where}
     ORDER BY c.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

async function listBatches(limit = 50) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const result = await query(
    `SELECT * FROM payout_batches ORDER BY created_at DESC LIMIT $1`,
    [lim],
  );
  return result.rows;
}

async function getSettings() {
  const result = await query(`SELECT * FROM developer_payout_settings WHERE id = 1`);
  return publicSettings(result.rows[0]);
}

function normalizeDestPatch(side, required) {
  if (!side || typeof side !== "object") return null;
  const hasPhone =
    side.account_ref != null && String(side.account_ref).trim() !== "";
  if (!hasPhone && !side.provider && side.account_name == null && !side.rail) {
    return null;
  }
  if (hasPhone) {
    const resolved = resolvePayoutDestination({
      phone: side.account_ref,
      provider: side.provider,
    });
    return {
      rail: side.rail || "mobile_money",
      provider: providerLabel(resolved.provider),
      account_ref: resolved.msisdn,
      account_name:
        side.account_name != null ? String(side.account_name).trim() : undefined,
    };
  }
  if (required) {
    const err = new Error("Phone number is required");
    err.status = 400;
    throw err;
  }
  return {
    rail: side.rail || null,
    provider: side.provider
      ? providerLabel(canonicalizeProvider(side.provider) || side.provider)
      : null,
    account_ref: null,
    account_name:
      side.account_name != null ? String(side.account_name).trim() : null,
  };
}

async function updateSettings(patch) {
  const current = await query(`SELECT * FROM developer_payout_settings WHERE id = 1`);
  const row = current.rows[0];
  const primary = normalizeDestPatch(patch.primary, false);
  const backup = normalizeDestPatch(patch.backup, false);

  const depRate =
    patch.deposit_rate_pct != null ? Number(patch.deposit_rate_pct) : null;
  const wdRate =
    patch.withdrawal_rate_pct != null ? Number(patch.withdrawal_rate_pct) : null;
  if (depRate != null && (!Number.isFinite(depRate) || depRate < 0 || depRate > 100)) {
    const err = new Error("deposit_rate_pct must be between 0 and 100");
    err.status = 400;
    throw err;
  }
  if (wdRate != null && (!Number.isFinite(wdRate) || wdRate < 0 || wdRate > 100)) {
    const err = new Error("withdrawal_rate_pct must be between 0 and 100");
    err.status = 400;
    throw err;
  }

  const updated = await query(
    `UPDATE developer_payout_settings SET
       primary_rail = COALESCE($1, primary_rail),
       primary_provider = COALESCE($2, primary_provider),
       primary_account_ref = COALESCE($3, primary_account_ref),
       primary_account_name = COALESCE($4, primary_account_name),
       backup_rail = COALESCE($5, backup_rail),
       backup_provider = COALESCE($6, backup_provider),
       backup_account_ref = COALESCE($7, backup_account_ref),
       backup_account_name = COALESCE($8, backup_account_name),
       max_single_payout_tzs = COALESCE($9, max_single_payout_tzs),
       min_withdraw_tzs = COALESCE($10, min_withdraw_tzs),
       auto_batch_enabled = COALESCE($11, auto_batch_enabled),
       schedule_cron = COALESCE($12, schedule_cron),
       deposit_rate_pct = COALESCE($13, deposit_rate_pct),
       withdrawal_rate_pct = COALESCE($14, withdrawal_rate_pct),
       updated_at = NOW()
     WHERE id = 1
     RETURNING *`,
    [
      primary?.rail || null,
      primary?.provider || null,
      primary?.account_ref || null,
      primary?.account_name != null ? primary.account_name : null,
      backup?.rail || null,
      backup?.provider || null,
      backup?.account_ref || null,
      backup?.account_name != null ? backup.account_name : null,
      patch.max_single_payout_tzs != null ? money(patch.max_single_payout_tzs) : null,
      patch.min_withdraw_tzs != null ? money(patch.min_withdraw_tzs) : null,
      patch.auto_batch_enabled != null ? Boolean(patch.auto_batch_enabled) : null,
      patch.schedule_cron || null,
      depRate,
      wdRate,
    ],
  );
  if (depRate != null || wdRate != null) {
    syncLiveRates(updated.rows[0] || row);
  }
  return publicSettings(updated.rows[0] || row);
}

function batchCode(kind) {
  const prefix = kind === "AUTO_12H" ? "A12" : "MN";
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${uuid().slice(0, 6).toUpperCase()}`;
}

async function createWithdrawalBatch({
  kind,
  note,
  destination,
  amount_tzs,
  phone,
  account_ref,
} = {}) {
  const batchKind = kind === "AUTO_12H" ? "AUTO_12H" : "MANUAL_NOW";

  const created = await withTransaction(async (client) => {
    const settingsRes = await client.query(
      `SELECT * FROM developer_payout_settings WHERE id = 1 FOR UPDATE`,
    );
    const settings = settingsRes.rows[0];
    if (!settings) {
      const err = new Error("Payout settings missing");
      err.status = 500;
      throw err;
    }

    const locked = await client.query(
      `SELECT * FROM dev_commissions
       WHERE payout_status = 'PENDING'
       ORDER BY created_at ASC
       FOR UPDATE SKIP LOCKED`,
    );
    if (locked.rows.length === 0) {
      const err = new Error("No available PENDING commissions to settle");
      err.status = 409;
      throw err;
    }

    const available = money(
      locked.rows.reduce((sum, row) => sum + Number(row.commission_tzs), 0),
    );

    let target = available;
    if (amount_tzs != null && amount_tzs !== "") {
      target = money(amount_tzs);
      if (!(target > 0)) {
        const err = new Error("Enter a withdraw amount greater than 0");
        err.status = 400;
        throw err;
      }
      if (target > available) {
        const err = new Error(
          `Amount ${target} TZS exceeds available ${available} TZS`,
        );
        err.status = 400;
        throw err;
      }
    }

    if (batchKind === "MANUAL_NOW" && target < Number(settings.min_withdraw_tzs)) {
      const err = new Error(
        `Amount ${target} TZS is below minimum withdraw ${settings.min_withdraw_tzs} TZS`,
      );
      err.status = 400;
      throw err;
    }

    // FIFO pick rows until we cover target; split last row if it overshoots.
    const selected = [];
    let running = 0;
    for (const row of locked.rows) {
      if (running >= target) break;
      selected.push(row);
      running = money(running + Number(row.commission_tzs));
    }
    if (selected.length === 0) {
      const err = new Error("No available PENDING commissions to settle");
      err.status = 409;
      throw err;
    }

    const last = selected[selected.length - 1];
    const beforeLast = money(running - Number(last.commission_tzs));
    const needFromLast = money(target - beforeLast);
    const excess = money(Number(last.commission_tzs) - needFromLast);

    if (excess > 0) {
      await client.query(
        `UPDATE dev_commissions
         SET commission_tzs = $1, updated_at = NOW()
         WHERE id = $2`,
        [needFromLast, last.id],
      );
      last.commission_tzs = needFromLast;
      const splitTag = uuid().slice(0, 8).toUpperCase();
      await client.query(
        `INSERT INTO dev_commissions (
           transaction_id, order_ref, gateway_tx_id, flow_type,
           gross_tzs, rate_pct, commission_tzs, payout_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING')`,
        [
          last.transaction_id,
          `${last.order_ref}#R${splitTag}`,
          `${last.gateway_tx_id}#R${splitTag}`,
          last.flow_type,
          last.gross_tzs,
          last.rate_pct,
          excess,
        ],
      );
    }

    const total = target;
    const maxSingle = Math.max(Number(settings.max_single_payout_tzs) || 1, 1);
    const splits = Math.max(1, Math.ceil(total / maxSingle));

    const useBackup = destination === "backup";
    const rawPhone =
      phone ||
      account_ref ||
      (useBackup ? settings.backup_account_ref : settings.primary_account_ref);
    const rawProvider = useBackup
      ? settings.backup_provider
      : settings.primary_provider;
    const resolved = resolvePayoutDestination({
      phone: rawPhone,
      provider: rawProvider,
    });

    const dest = {
      rail: useBackup
        ? settings.backup_rail || "mobile_money"
        : settings.primary_rail || "mobile_money",
      provider: providerLabel(resolved.provider),
      account_ref: resolved.msisdn,
      account_name: useBackup
        ? settings.backup_account_name
        : settings.primary_account_name,
    };

    const code = batchCode(batchKind);
    const batchRes = await client.query(
      `INSERT INTO payout_batches (
         code, kind, status, amount_tzs, splits_count,
         rail, provider, account_ref, account_name, note
       ) VALUES ($1,$2,'QUEUED',$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [
        code,
        batchKind,
        total,
        splits,
        dest.rail,
        dest.provider,
        dest.account_ref,
        dest.account_name,
        note || null,
      ],
    );
    const batch = batchRes.rows[0];
    const ids = selected.map((r) => r.id);
    await client.query(
      `UPDATE dev_commissions
       SET payout_status = 'BATCHED', payout_batch_id = $1, updated_at = NOW()
       WHERE id = ANY($2::uuid[])`,
      [batch.id, ids],
    );

    return { batch, locked_count: ids.length, amount_tzs: total, dest };
  });

  // Initiate outside the lock: Mode B queues manually, or optional provider → PROCESSING.
  let payout = { mode: "manual", status: "QUEUED", provider_ref: null };
  try {
    payout = await initiatePayout({
      code: created.batch.code,
      amount_tzs: created.amount_tzs,
      msisdn: created.dest.account_ref,
      provider: created.dest.provider,
      account_name: created.dest.account_name,
      note,
    });
  } catch (err) {
    if (config.payoutProviderUrl) {
      await settleBatch(created.batch.code, {
        outcome: "FAILED",
        failure_reason: err.message || "Payout provider failed",
      });
      throw err;
    }
  }

  if (payout.status === "PROCESSING") {
    const updated = await query(
      `UPDATE payout_batches
       SET status = 'PROCESSING',
           payment_ref = COALESCE($2, payment_ref),
           updated_at = NOW()
       WHERE code = $1
       RETURNING *`,
      [created.batch.code, payout.provider_ref || null],
    );
    created.batch = updated.rows[0] || created.batch;
  }

  return {
    batch: created.batch,
    locked_count: created.locked_count,
    amount_tzs: created.amount_tzs,
    destination: {
      msisdn: created.dest.account_ref,
      provider: created.dest.provider,
      account_name: created.dest.account_name,
    },
    payout,
  };
}

async function settleBatch(
  idOrCode,
  { outcome, failure_reason, payment_ref, reference } = {},
) {
  const wanted = String(outcome || "").toUpperCase();
  if (wanted !== "PAID" && wanted !== "FAILED") {
    const err = new Error("outcome must be PAID or FAILED");
    err.status = 400;
    throw err;
  }

  const ref = String(payment_ref || reference || "").trim();
  if (wanted === "PAID" && !ref) {
    const err = new Error("Payment reference is required to mark PAID");
    err.status = 400;
    throw err;
  }

  return withTransaction(async (client) => {
    const found = await client.query(
      `SELECT * FROM payout_batches
       WHERE id::text = $1 OR code = $1
       FOR UPDATE`,
      [idOrCode],
    );
    const batch = found.rows[0];
    if (!batch) {
      const err = new Error("Batch not found");
      err.status = 404;
      throw err;
    }
    if (batch.status === "PAID") {
      return { batch, already: true };
    }
    if (!["QUEUED", "PROCESSING"].includes(batch.status)) {
      const err = new Error(`Batch cannot be settled from status ${batch.status}`);
      err.status = 409;
      throw err;
    }

    if (wanted === "PAID") {
      await client.query(
        `UPDATE payout_batches
         SET status = 'PAID',
             payment_ref = $2,
             settled_at = NOW(),
             failure_reason = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [batch.id, ref],
      );
      await client.query(
        `UPDATE dev_commissions
         SET payout_status = 'PAID', updated_at = NOW()
         WHERE payout_batch_id = $1 AND payout_status = 'BATCHED'`,
        [batch.id],
      );
    } else {
      await client.query(
        `UPDATE payout_batches
         SET status = 'FAILED',
             failure_reason = $2,
             settled_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [batch.id, failure_reason || "Settlement failed"],
      );
      // Return funds to AVAILABLE: PENDING + clear batch link.
      await client.query(
        `UPDATE dev_commissions
         SET payout_status = 'PENDING', payout_batch_id = NULL, updated_at = NOW()
         WHERE payout_batch_id = $1 AND payout_status = 'BATCHED'`,
        [batch.id],
      );
    }

    const refreshed = await client.query(
      `SELECT * FROM payout_batches WHERE id = $1`,
      [batch.id],
    );
    return { batch: refreshed.rows[0], already: false };
  });
}

async function runAuto12hBatch() {
  const settings = await getSettings();
  if (!settings?.auto_batch_enabled) {
    return { skipped: true, reason: "auto_batch_disabled" };
  }
  try {
    return await createWithdrawalBatch({
      kind: "AUTO_12H",
      note: "Automatic 12-hour settlement batch",
      destination: "primary",
    });
  } catch (err) {
    if (err.status === 409) return { skipped: true, reason: "no_pending" };
    throw err;
  }
}

module.exports = {
  upsertGatewayTransaction,
  getOverview,
  listCommissions,
  listBatches,
  getSettings,
  updateSettings,
  createWithdrawalBatch,
  settleBatch,
  runAuto12hBatch,
  ensureRateColumns,
  money,
};
