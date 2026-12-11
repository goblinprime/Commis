const crypto = require("crypto");
const { config } = require("./config");

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) {
    // still do a compare to reduce timing leaks on length
    crypto.timingSafeEqual(
      crypto.createHash("sha256").update(left).digest(),
      crypto.createHash("sha256").update(right).digest(),
    );
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const provided = String(signatureHeader || "")
    .trim()
    .replace(/^sha256=/i, "");
  if (!provided) return false;
  const expected = crypto
    .createHmac("sha256", config.webhookSecret)
    .update(rawBody)
    .digest("hex");
  return timingSafeEqualString(provided, expected);
}

function assertAdminPin(pin) {
  if (!timingSafeEqualString(pin, config.adminPin)) {
    const err = new Error("Invalid security PIN");
    err.status = 401;
    throw err;
  }
}

module.exports = {
  verifyWebhookSignature,
  assertAdminPin,
  timingSafeEqualString,
};
