import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';

const ALLOWED_ORIGINS = new Set([
  'https://plivqo.vercel.app',
  'https://autrobook.vercel.app'
]);

const VALID_LANGS = new Set([
  'en', 'bn', 'hi', 'ar', 'es', 'fr', 'de', 'pt', 'ru', 'ja'
]);

const MAX_OTP_ATTEMPTS = 5;
const RESET_TOKEN_TTL_SECONDS = 60; // 1 minute
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function getEnvConfig() {
  const databaseUrl = String(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || '').trim();
  const emailUser = String(process.env.EMAIL_USER || process.env.GMAIL_USER || '').trim();
  const emailPass = String(process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD || '').trim();
  const otpSecret = String(process.env.OTP_SECRET || emailPass || emailUser || '').trim();
  return { databaseUrl, emailUser, emailPass, otpSecret };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function normalizePurpose(raw) {
  const p = String(raw || 'signup').trim().toLowerCase();
  return p === 'forgot_password' ? 'forgot_password' : 'signup';
}

function hashOtp(email, otp, purpose, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${purpose}:${email}:${otp}`)
    .digest('hex');
}

function hashOtpLegacy(email, otp, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${email}:${otp}`)
    .digest('hex');
}

function signResetToken(email, deviceHash, secret) {
  const exp = Math.floor(Date.now() / 1000) + RESET_TOKEN_TTL_SECONDS;
  const payload = Buffer.from(
    JSON.stringify({ email, deviceHash: deviceHash || '', exp, purpose: 'forgot_password' })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function sanitizeUsername(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 30);
}

function sanitizeLang(raw) {
  const code = String(raw || 'en').toLowerCase().trim().split('-')[0];
  return VALID_LANGS.has(code) ? code : 'en';
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function applySecurityHeaders(req, res) {
  const origin = String(req.headers.origin || '').trim();
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Plivqo-Nonce');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

async function ensureTables(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      lang TEXT NOT NULL DEFAULT 'en',
      email_verified BOOLEAN NOT NULL DEFAULT TRUE,
      fingerprint_credential_id TEXT,
      device_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;

  await sql`
    ALTER TABLE plivqo_users
    ADD COLUMN IF NOT EXISTS password_hash TEXT,
    ADD COLUMN IF NOT EXISTS fingerprint_credential_id TEXT,
    ADD COLUMN IF NOT EXISTS device_hash TEXT;
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES plivqo_users(id) ON DELETE CASCADE,
      device_hash TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return crypto.timingSafeEqual(bufA, bufB);
}

async function fetchOtpRecord(sql, email, purpose) {
  try {
    const rows = await sql`
      SELECT email, purpose, otp_hash, expires_at, attempts, device_hash, fingerprint_hash
      FROM plivqo_otps
      WHERE email = ${email} AND purpose = ${purpose}
      LIMIT 1;
    `;
    return { record: rows[0] || null, hasPurposeCol: true };
  } catch (_) {
    const rows = await sql`
      SELECT email, otp_hash, expires_at, attempts, device_hash
      FROM plivqo_otps
      WHERE email = ${email}
      LIMIT 1;
    `;
    return { record: rows[0] || null, hasPurposeCol: false };
  }
}

async function incrementOtpAttempts(sql, email, purpose, hasPurposeCol) {
  if (hasPurposeCol) {
    await sql`
      UPDATE plivqo_otps
      SET attempts = attempts + 1
      WHERE email = ${email} AND purpose = ${purpose};
    `;
  } else {
    await sql`
      UPDATE plivqo_otps
      SET attempts = attempts + 1
      WHERE email = ${email};
    `;
  }
}

async function deleteOtpRecord(sql, email, purpose, hasPurposeCol) {
  if (hasPurposeCol) {
    return sql`
      DELETE FROM plivqo_otps
      WHERE email = ${email} AND purpose = ${purpose}
      RETURNING email;
    `;
  }
  return sql`
    DELETE FROM plivqo_otps
    WHERE email = ${email}
    RETURNING email;
  `;
}

export default async function handler(req, res) {
  applySecurityHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { databaseUrl, otpSecret } = getEnvConfig();
    if (!databaseUrl || !otpSecret) {
      return res.status(500).json({ error: 'Server environment variables missing' });
    }

    let body = {};
    if (typeof req.body === 'string') {
      try {
        body = req.body ? JSON.parse(req.body) : {};
      } catch (_) {
        return res.status(400).json({ error: 'Invalid JSON body' });
      }
    } else if (req.body && typeof req.body === 'object') {
      body = req.body;
    }

    const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const otp = String(body.otp || '').replace(/\D/g, '').slice(0, 6);
    const purpose = normalizePurpose(body.purpose);
    const name = String(body.name || '').trim().replace(/[<>]/g, '').slice(0, 80);
    const username = sanitizeUsername(body.username);
    const lang = sanitizeLang(body.lang);
    const nonceHeader = String(req.headers['x-plivqo-nonce'] || body.nonce || '').trim();
    const fingerprintCredentialId = String(body.fingerprintCredentialId || '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 512);
    const deviceHash = String(body.deviceHash || '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 128);

    if (!nonceHeader || !/^[a-zA-Z0-9_-]{12,64}$/.test(nonceHeader)) {
      return res.status(400).json({ error: 'Invalid request nonce' });
    }

    if (!isValidEmail(email) || otp.length !== 6) {
      return res.status(400).json({ error: 'Valid email and 6-digit OTP are required' });
    }

    if (purpose === 'signup' && (!fingerprintCredentialId || fingerprintCredentialId.length < 16)) {
      return res.status(403).json({ error: 'Fingerprint verification is required' });
    }

    const sql = neon(databaseUrl);

    const { record, hasPurposeCol } = await fetchOtpRecord(sql, email, purpose);
    if (!record) {
      return res.status(400).json({ error: 'OTP not found or expired' });
    }

    if (new Date(record.expires_at).getTime() <= Date.now()) {
      await deleteOtpRecord(sql, email, purpose, hasPurposeCol);
      return res.status(400).json({ error: 'OTP expired' });
    }

    if (Number(record.attempts) >= MAX_OTP_ATTEMPTS) {
      await deleteOtpRecord(sql, email, purpose, hasPurposeCol);
      return res.status(429).json({ error: 'Too many invalid attempts' });
    }

    const expectedHash = hasPurposeCol
      ? hashOtp(email, otp, purpose, otpSecret)
      : hashOtpLegacy(email, otp, otpSecret);

    if (!safeEqualHex(String(record.otp_hash || ''), expectedHash)) {
      await incrementOtpAttempts(sql, email, purpose, hasPurposeCol);
      return res.status(400).json({ error: 'Invalid OTP' });
    }

    const effectiveDeviceHash = deviceHash || String(record.device_hash || '').trim() || null;

    if (purpose === 'forgot_password') {
      await ensureTables(sql);

      const existingUser = await sql`
        SELECT id FROM plivqo_users WHERE email = ${email} LIMIT 1;
      `;
      if (!existingUser.length) {
        return res.status(404).json({ error: 'No account found with this email' });
      }

      const consumed = await deleteOtpRecord(sql, email, purpose, hasPurposeCol);
      if (!consumed.length) {
        return res.status(400).json({ error: 'OTP already used or expired' });
      }

      const resetToken = signResetToken(email, effectiveDeviceHash, otpSecret);
      return res.status(200).json({
        ok: true,
        purpose: 'forgot_password',
        verified: true,
        resetToken,
        expiresIn: RESET_TOKEN_TTL_SECONDS
      });
    }

    // Signup flow
    const consumed = await deleteOtpRecord(sql, email, purpose, hasPurposeCol);
    if (!consumed.length) {
      return res.status(400).json({ error: 'OTP already used or expired' });
    }

    await ensureTables(sql);

    const existing = await sql`
      SELECT id, name, username, email, lang, fingerprint_credential_id
      FROM plivqo_users
      WHERE email = ${email}
      LIMIT 1;
    `;

    let user;
    if (existing.length > 0) {
      const updated = await sql`
        UPDATE plivqo_users
        SET
          lang = ${lang},
          email_verified = TRUE,
          fingerprint_credential_id = COALESCE(fingerprint_credential_id, ${fingerprintCredentialId}),
          device_hash = COALESCE(device_hash, ${effectiveDeviceHash}),
          updated_at = NOW()
        WHERE email = ${email}
        RETURNING id, name, username, email, lang;
      `;
      user = updated[0];
    } else {
      if (effectiveDeviceHash) {
        const duplicateDevice = await sql`
          SELECT id FROM plivqo_users WHERE device_hash = ${effectiveDeviceHash} LIMIT 1;
        `;
        if (duplicateDevice.length > 0) {
          return res.status(403).json({ error: 'Account already exists on this device' });
        }
      }

      const finalName = name || email.split('@')[0];
      const baseUsername = username.length >= 3
        ? username
        : sanitizeUsername(email.split('@')[0]) || 'user';
      const userId = crypto.randomUUID();

      let finalUsername = baseUsername;
      for (let i = 0; i < 5; i++) {
        const taken = await sql`
          SELECT id FROM plivqo_users WHERE username = ${finalUsername} LIMIT 1;
        `;
        if (!taken.length) break;
        finalUsername = `${baseUsername.slice(0, 22)}_${crypto.randomInt(100, 9999)}`;
      }

      const inserted = await sql`
        INSERT INTO plivqo_users (
          id, name, username, email, lang, email_verified, fingerprint_credential_id, device_hash
        )
        VALUES (
          ${userId}, ${finalName}, ${finalUsername}, ${email}, ${lang}, TRUE,
          ${fingerprintCredentialId}, ${effectiveDeviceHash}
        )
        RETURNING id, name, username, email, lang;
      `;
      user = inserted[0];
    }

    const sessionToken = crypto.randomBytes(32).toString('hex');
    const sessionExpiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

    await sql`
      INSERT INTO plivqo_sessions (token_hash, user_id, device_hash, expires_at)
      VALUES (${sha256(sessionToken)}, ${user.id}, ${effectiveDeviceHash}, ${sessionExpiresAt.toISOString()});
    `;

    res.setHeader(
      'Set-Cookie',
      `plivqo_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${SESSION_TTL_SECONDS}`
    );

    return res.status(200).json({
      ok: true,
      purpose: 'signup',
      user,
      token: sessionToken
    });
  } catch (err) {
    console.error('verify-otp error:', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
}
