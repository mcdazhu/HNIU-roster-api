const crypto = require("crypto");

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return salt + ":" + hash;
}

function verifyPassword(password, stored) {
  if (!stored || stored.indexOf(":") < 0) return false;
  const parts = stored.split(":");
  const salt = parts[0];
  const expected = Buffer.from(parts[1], "hex");
  const actual = crypto.scryptSync(String(password), salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function secret() {
  return process.env.SESSION_SECRET || "roster-dev-secret-change-me";
}

function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function signToken(payload, days) {
  const body = Object.assign({}, payload, {
    exp: Date.now() + (days || 30) * 24 * 3600 * 1000
  });
  const data = b64(body);
  const sig = crypto.createHmac("sha256", secret()).update(data).digest("base64url");
  return data + "." + sig;
}

function verifyToken(token) {
  if (!token || token.indexOf(".") < 0) return null;
  const parts = token.split(".");
  const data = parts[0];
  const sig = parts[1];
  const expect = crypto.createHmac("sha256", secret()).update(data).digest("base64url");
  if (sig !== expect) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function bearer(req) {
  const h = req.headers.authorization || "";
  if (h.indexOf("Bearer ") === 0) return h.slice(7);
  const custom = req.headers["x-auth-token"];
  return typeof custom === "string" ? custom : "";
}

function requireAdmin(req, res, next) {
  const payload = verifyToken(bearer(req));
  if (!payload || payload.role !== "admin") {
    return res.status(401).json({ code: "unauthorized", message: "需要管理员登录" });
  }
  req.user = payload;
  next();
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  requireAdmin
};
