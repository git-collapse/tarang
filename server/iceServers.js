import crypto from 'crypto';

export const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeMeteredDomain(raw) {
  const trimmed = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.includes('.') ? trimmed : `${trimmed}.metered.live`;
}

async function fetchMeteredTurnServers(fetchImpl) {
  const domain = normalizeMeteredDomain(process.env.METERED_DOMAIN || process.env.METERED_APP_NAME);
  const apiKey = process.env.METERED_API_KEY?.trim();
  if (!domain || !apiKey) return null;

  const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Metered TURN API HTTP ${res.status}`);
  }
  const list = await res.json();
  if (!Array.isArray(list)) {
    throw new Error('Metered TURN API returned invalid format');
  }
  return list.filter((entry) => entry && entry.urls && entry.username && entry.credential);
}

async function fetchCloudflareTurnServers(fetchImpl) {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!keyId || !apiToken) return null;

  const ttl = parsePositiveInt(process.env.TURN_TTL_SECONDS, 3600);
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ttl }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare TURN API HTTP ${res.status}`);
  }
  const data = await res.json();
  const servers = Array.isArray(data?.iceServers) ? data.iceServers : Array.isArray(data) ? data : null;
  if (!servers) {
    throw new Error('Cloudflare TURN API returned invalid format');
  }
  return servers.filter((entry) => entry && entry.urls && entry.username && entry.credential);
}

function buildHmacTurnServers() {
  const rawUrls = process.env.TURN_URLS?.trim() || process.env.TURN_URL?.trim();
  const authSecret = process.env.TURN_AUTH_SECRET?.trim();
  if (!rawUrls || !authSecret) return null;

  const urls = rawUrls.split(',').map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) return null;

  const ttl = parsePositiveInt(process.env.TURN_TTL_SECONDS, 3600);
  const expiry = Math.floor(Date.now() / 1000) + ttl;
  const username = `${expiry}:tarang`;
  const credential = crypto.createHmac('sha1', authSecret).update(username).digest('base64');

  return [{ urls, username, credential }];
}

export async function getIceServersConfig({ fetchImpl = fetch } = {}) {
  const iceServers = [...STUN_SERVERS];
  let turnServers = null;

  try {
    turnServers =
      (await fetchMeteredTurnServers(fetchImpl)) ||
      (await fetchCloudflareTurnServers(fetchImpl)) ||
      buildHmacTurnServers();
  } catch (err) {
    console.warn(`[ICE] TURN credential fetch failed, falling back to STUN only: ${err.message}`);
    turnServers = null;
  }

  if (Array.isArray(turnServers) && turnServers.length > 0) {
    iceServers.push(...turnServers);
    return { iceServers, turnEnabled: true };
  }

  return { iceServers, turnEnabled: false };
}

export function createIceServersHandler(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const rateLimitMax = options.rateLimitMax ?? parsePositiveInt(process.env.ICE_RATE_LIMIT_MAX, 30);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? parsePositiveInt(process.env.ICE_RATE_LIMIT_WINDOW_MS, 60_000);
  const ipHits = new Map();

  function checkRateLimit(ip, now) {
    const windowStart = now - rateLimitWindowMs;
    const recent = (ipHits.get(ip) || []).filter((ts) => ts > windowStart);

    if (recent.length >= rateLimitMax) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + rateLimitWindowMs - now) / 1000));
      ipHits.set(ip, recent);
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    recent.push(now);
    ipHits.set(ip, recent);

    if (ipHits.size > 1000) {
      for (const [key, timestamps] of ipHits.entries()) {
        const active = timestamps.filter((ts) => ts > windowStart);
        if (active.length === 0) ipHits.delete(key);
        else ipHits.set(key, active);
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, rateLimitMax - recent.length),
      retryAfterSec: 0,
    };
  }

  return async function handleIceServers(req, res) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const rateCheck = checkRateLimit(ip, Date.now());

    res.setHeader('X-RateLimit-Limit', String(rateLimitMax));
    res.setHeader('X-RateLimit-Remaining', String(rateCheck.remaining));
    res.setHeader('Cache-Control', 'no-store');

    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      return res.status(429).json({
        error: `Too many ICE server requests. Please wait ${rateCheck.retryAfterSec}s and try again.`,
      });
    }

    const result = await getIceServersConfig({ fetchImpl });
    return res.json(result);
  };
}

export const handleIceServers = createIceServersHandler();
