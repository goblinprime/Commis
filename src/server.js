const express = require("express");
const cors = require("cors");
const cron = require("node-cron");
const { config } = require("./config");
const { createRouter } = require("./routes");
const { runAuto12hBatch, ensureRateColumns } = require("./services/ledger");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(
  cors({
    origin(origin, cb) {
      // Non-browser clients (curl, hotspot webhook) send no Origin.
      if (!origin) return cb(null, true);
      if (config.corsOrigins.includes(origin)) return cb(null, true);
      console.warn("[commis-ledger] CORS rejected origin:", origin);
      return cb(null, false);
    },
    credentials: true,
    methods: ["GET", "HEAD", "PUT", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Accept", "X-Signature"],
  }),
);

// Block unexpected cross-site writes, but allow the trusted dashboard Origin
// (commiss.onrender.com and local Vite) which is a separate host by design.
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return next();
  }
  if (req.path.startsWith("/api/webhooks/")) return next();
  const origin = req.get("origin");
  if (origin && config.corsOrigins.includes(origin)) return next();
  const site = req.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return res.status(403).json({ error: "Cross-site write blocked" });
  }
  return next();
});

app.use(createRouter());

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) {
    console.error("[commis-ledger]", err);
  }
  res.status(status).json({
    error: err.message || "Internal error",
  });
});

if (config.autoBatchEnabled && cron.validate(config.autoBatchCron)) {
  cron.schedule(config.autoBatchCron, async () => {
    try {
      const result = await runAuto12hBatch();
      console.log("[commis-ledger] AUTO_12H", JSON.stringify(result));
    } catch (err) {
      console.error("[commis-ledger] AUTO_12H failed", err.message);
    }
  });
  console.log(`[commis-ledger] AUTO_12H cron=${config.autoBatchCron}`);
} else {
  console.log("[commis-ledger] AUTO_12H disabled — commissions accumulate until manual withdraw");
}

ensureRateColumns()
  .then(() => {
    console.log("[commis-ledger] commission rate columns ready");
  })
  .catch((err) => {
    console.error("[commis-ledger] rate column ensure failed:", err.message);
  });

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(`[commis-ledger] listening on :${config.port}`);
  console.log(`[commis-ledger] CORS origins: ${config.corsOrigins.join(", ")}`);
});

module.exports = { app, server };
