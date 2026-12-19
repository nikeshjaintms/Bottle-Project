/**
 * Bounded in-memory sliding-window rate limiter for POST /api/auth/login.
 * Protects against brute-force per (IP + email) and excessive burst per IP
 * without locking out legitimate users sharing an office NAT IP.
 */

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ACCOUNT_ATTEMPTS = 10;  // per IP + email
const MAX_IP_BURST = 40;          // per IP across all accounts
const MAX_ENTRIES = 5000;

const accountHits = new Map();
const ipHits = new Map();

function pruneAndCount(map, key, now) {
  let list = map.get(key);
  if (!list) return 0;
  list = list.filter((ts) => now - ts < WINDOW_MS);
  if (list.length === 0) {
    map.delete(key);
    return 0;
  }
  map.set(key, list);
  return list.length;
}

function recordHit(map, key, now) {
  if (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const list = map.get(key) || [];
  list.push(now);
  map.set(key, list);
}

exports.loginRateLimit = (req, res, next) => {
  const now = Date.now();
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const accountKey = `${ip}:${email}`;

  const ipCount = pruneAndCount(ipHits, ip, now);
  const accountCount = email ? pruneAndCount(accountHits, accountKey, now) : 0;

  if (ipCount >= MAX_IP_BURST || accountCount >= MAX_ACCOUNT_ATTEMPTS) {
    const retryAfterSeconds = Math.ceil(WINDOW_MS / 1000);
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      message: "Too many login attempts. Please try again later.",
      retryAfterSeconds,
    });
  }

  recordHit(ipHits, ip, now);
  if (email) recordHit(accountHits, accountKey, now);
  next();
};
