-- Partner Ledger / Mode B payout queue
-- Run once against your Postgres database:
--   psql "$DATABASE_URL" -f schema.sql

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

DO $$ BEGIN
  CREATE TYPE gateway_tx_status AS ENUM ('PENDING', 'COMPLETED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE ledger_flow_type AS ENUM ('DEPOSIT', 'WITHDRAWAL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE commission_status AS ENUM ('PENDING', 'BATCHED', 'PAID', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE batch_kind AS ENUM ('AUTO_12H', 'MANUAL_NOW');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE batch_status AS ENUM ('QUEUED', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE payout_rail AS ENUM ('mobile_money', 'lipa_namba', 'bank');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Gateway payment mirror (settled + in-flight)
CREATE TABLE IF NOT EXISTS transactions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_ref         TEXT NOT NULL,
  transaction_id    TEXT NOT NULL,
  flow_type         ledger_flow_type NOT NULL DEFAULT 'DEPOSIT',
  amount_tzs        NUMERIC(14, 2) NOT NULL CHECK (amount_tzs >= 0),
  currency          TEXT NOT NULL DEFAULT 'TZS',
  status            gateway_tx_status NOT NULL DEFAULT 'PENDING',
  is_test           BOOLEAN NOT NULL DEFAULT FALSE,
  gateway           TEXT,
  msisdn            TEXT,
  merchant_id       TEXT,
  raw_payload       JSONB,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT transactions_order_ref_uid UNIQUE (order_ref),
  CONSTRAINT transactions_transaction_id_uid UNIQUE (transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_transactions_status_occurred
  ON transactions (status, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_is_test
  ON transactions (is_test);

-- Settled partner commissions only (COMPLETED + non-test)
CREATE TABLE IF NOT EXISTS payout_batches (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                 TEXT NOT NULL UNIQUE,
  kind                 batch_kind NOT NULL,
  status               batch_status NOT NULL DEFAULT 'QUEUED',
  amount_tzs           NUMERIC(14, 2) NOT NULL DEFAULT 0,
  splits_count         INTEGER NOT NULL DEFAULT 1 CHECK (splits_count >= 1),
  rail                 payout_rail,
  provider             TEXT,
  account_ref          TEXT,
  account_name         TEXT,
  note                 TEXT,
  payment_ref          TEXT,
  failure_reason       TEXT,
  requested_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at           TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payout_batches_created
  ON payout_batches (created_at DESC);

CREATE TABLE IF NOT EXISTS dev_commissions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id       UUID NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  order_ref            TEXT NOT NULL,
  gateway_tx_id        TEXT NOT NULL,
  flow_type            ledger_flow_type NOT NULL,
  gross_tzs            NUMERIC(14, 2) NOT NULL,
  rate_pct             NUMERIC(8, 4) NOT NULL,
  commission_tzs       NUMERIC(14, 2) NOT NULL CHECK (commission_tzs >= 0),
  payout_status        commission_status NOT NULL DEFAULT 'PENDING',
  payout_batch_id      UUID REFERENCES payout_batches(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT dev_commissions_order_ref_uid UNIQUE (order_ref),
  CONSTRAINT dev_commissions_gateway_tx_uid UNIQUE (gateway_tx_id)
);

CREATE INDEX IF NOT EXISTS idx_dev_commissions_payout_status
  ON dev_commissions (payout_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dev_commissions_batch
  ON dev_commissions (payout_batch_id);

CREATE TABLE IF NOT EXISTS developer_payout_settings (
  id                      SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  primary_rail            payout_rail NOT NULL DEFAULT 'mobile_money',
  primary_provider        TEXT NOT NULL DEFAULT 'MPESA',
  primary_account_ref     TEXT NOT NULL DEFAULT '',
  primary_account_name    TEXT NOT NULL DEFAULT '',
  backup_rail             payout_rail NOT NULL DEFAULT 'lipa_namba',
  backup_provider         TEXT NOT NULL DEFAULT '',
  backup_account_ref      TEXT NOT NULL DEFAULT '',
  backup_account_name     TEXT NOT NULL DEFAULT '',
  max_single_payout_tzs   NUMERIC(14, 2) NOT NULL DEFAULT 300000,
  min_withdraw_tzs        NUMERIC(14, 2) NOT NULL DEFAULT 5000,
  deposit_rate_pct        NUMERIC(8, 4) NOT NULL DEFAULT 5,
  withdrawal_rate_pct     NUMERIC(8, 4) NOT NULL DEFAULT 0,
  auto_batch_enabled      BOOLEAN NOT NULL DEFAULT FALSE,
  schedule_cron           TEXT NOT NULL DEFAULT '0 */12 * * *',
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe upgrades for existing Render databases
ALTER TABLE developer_payout_settings
  ADD COLUMN IF NOT EXISTS deposit_rate_pct NUMERIC(8, 4) NOT NULL DEFAULT 5;
ALTER TABLE developer_payout_settings
  ADD COLUMN IF NOT EXISTS withdrawal_rate_pct NUMERIC(8, 4) NOT NULL DEFAULT 0;

INSERT INTO developer_payout_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;
