# Commis — Settlement Ledger + Mode B Payout Queue

Backend for the partner settlement dashboard at
[commiss.onrender.com](https://commiss.onrender.com/).

Neutral ledger terminology (no personal attribution in API labels).

## Stack

- Node.js + Express
- PostgreSQL (`schema.sql`)
- HMAC-SHA256 settlement webhook from `sensiblehotspot.cloud`
- Anytime `MANUAL_NOW` withdrawals (PIN); 12h auto-batch off by default

## Quick start

```bash
cp .env.example .env
npm install
npm run db:migrate
npm run dev
```

See `ENV_VARS.md` for every variable and where to set it.

## Frontend client

Use `src/services/settlementApi.ts` with:

```bash
VITE_API_BASE_URL=https://YOUR-LEDGER-API.onrender.com
```

The static dashboard (`index.html`) can keep demo mode until that URL is wired.
