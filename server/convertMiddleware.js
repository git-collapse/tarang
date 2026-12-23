import {
  MAX_CODE_CHARS,
  isSupportedSourceLanguage,
  isSupportedTargetLanguage,
  normalizeLanguageId,
} from '../src/utils/codeLanguages.js';
import { LlmError, convertCodeWithLlm } from './llmProvider.js';

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getUtcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function getClientIp(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(ip);
}

export function createConvertHandler(options = {}) {
  const llmCall = options.llmCall || convertCodeWithLlm;
  const rateLimitMax = options.rateLimitMax ?? parsePositiveInt(process.env.CONVERT_RATE_LIMIT_MAX, 15);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? parsePositiveInt(process.env.CONVERT_RATE_LIMIT_WINDOW_MS, 60_000);
  const dailyCap = options.dailyCap ?? parsePositiveInt(process.env.CONVERT_DAILY_CAP, 500);

  // ip -> number[] (timestamps in current window)
  const ipHits = new Map();
  let dailyState = { date: getUtcDateKey(), count: 0 };

  function checkAndRecordIpRateLimit(ip, now) {
    const windowStart = now - rateLimitWindowMs;
    const recent = (ipHits.get(ip) || []).filter((ts) => ts > windowStart);

    if (recent.length >= rateLimitMax) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + rateLimitWindowMs - now) / 1000));
      ipHits.set(ip, recent);
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    recent.push(now);
    ipHits.set(ip, recent);

    // Opportunistic cleanup so long-lived processes don't accumulate stale IP keys
    if (ipHits.size > 1000) {
      for (const [key, timestamps] of ipHits.entries()) {
        const active = timestamps.filter((ts) => ts > windowStart);
        if (active.length === 0) {
          ipHits.delete(key);
        } else {
          ipHits.set(key, active);
        }
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, rateLimitMax - recent.length),
      retryAfterSec: 0,
    };
  }

  function checkDailyGlobalCap() {
    const today = getUtcDateKey();
    if (dailyState.date !== today) {
      dailyState = { date: today, count: 0 };
    }
    return dailyState.count < dailyCap;
  }

  function incrementDailyGlobalCap() {
    const today = getUtcDateKey();
    if (dailyState.date !== today) {
      dailyState = { date: today, count: 1 };
    } else {
      dailyState.count += 1;
    }
  }

  return async function handleConvert(req, res) {
    const now = Date.now();
    const clientIp = getClientIp(req);
    const rateCheck = checkAndRecordIpRateLimit(clientIp, now);

    res.setHeader('X-RateLimit-Limit', String(rateLimitMax));
    res.setHeader('X-RateLimit-Remaining', String(rateCheck.remaining));

    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      return res.status(429).json({
        error: `Too many conversion requests from your IP. Please wait ${rateCheck.retryAfterSec}s and try again.`,
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }

    const { code, sourceLang = 'auto', targetLang } = body;

    if (typeof code !== 'string' || code.trim().length === 0) {
      return res.status(400).json({ error: 'Please enter or select source code to convert.' });
    }

    if (code.length > MAX_CODE_CHARS) {
      return res.status(400).json({
        error: `Code exceeds the maximum limit of ${MAX_CODE_CHARS.toLocaleString()} characters.`,
      });
    }

    const rawSource = typeof sourceLang === 'string' && sourceLang.trim() ? sourceLang : 'auto';
    if (!isSupportedSourceLanguage(rawSource)) {
      return res.status(400).json({ error: 'Unsupported source language selected.' });
    }

    if (typeof targetLang !== 'string' || !isSupportedTargetLanguage(targetLang)) {
      return res.status(400).json({ error: 'Unsupported or missing target language.' });
    }

    const normalizedSource = normalizeLanguageId(rawSource);
    const normalizedTarget = normalizeLanguageId(targetLang);

    if (normalizedSource !== 'auto' && normalizedSource === normalizedTarget) {
      return res.status(400).json({ error: 'Source and target languages must be different.' });
    }

    if (!checkDailyGlobalCap()) {
      return res.status(429).json({
        error: 'Daily global code conversion limit reached. Please try again tomorrow.',
      });
    }

    incrementDailyGlobalCap();

    try {
      const result = await llmCall({
        code,
        sourceLang: normalizedSource,
        targetLang: normalizedTarget,
      });

      return res.status(200).json({
        code: result.code,
        detectedLang: result.detectedLang,
        warnings: result.warnings,
      });
    } catch (err) {
      if (err instanceof LlmError) {
        console.warn(`[Convert] Request failed (${err.statusCode} ${err.errorCode})`);
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error('[Convert] Unexpected conversion error');
      return res.status(500).json({ error: 'Code conversion failed unexpectedly. Please try again.' });
    }
  };
}

export const handleConvert = createConvertHandler();
