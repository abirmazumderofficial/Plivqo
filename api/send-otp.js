import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { neon } from '@neondatabase/serverless';

const ALLOWED_ORIGINS = new Set([
  'https://plivqo.vercel.app',
  'https://autrobook.vercel.app'
]);

const DISPOSABLE_DOMAINS = new Set([
  'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'mailinator.com',
  'yopmail.com', 'trashmail.com', 'fakeinbox.com', 'throwawaymail.com',
  'getnada.com', 'temp-mail.org', 'sharklasers.com', 'dispostable.com',
  'mintemail.com', 'emailondeck.com', 'mohmal.com', 'maildrop.cc'
]);

const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 5;

function getEnvConfig() {
  const emailUser = String(process.env.EMAIL_USER || process.env.GMAIL_USER || '').trim();
  const emailPass = String(process.env.EMAIL_PASS || process.env.GMAIL_APP_PASSWORD || '').trim();
  const databaseUrl = String(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || '').trim();
  const otpSecret = String(process.env.OTP_SECRET || emailPass || '').trim();
  return { emailUser, emailPass, databaseUrl, otpSecret };
}

function getClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  return (xff || realIp || 'unknown').slice(0, 80);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function isDisposableEmail(email) {
  const domain = String(email || '').split('@')[1]?.toLowerCase() || '';
  return DISPOSABLE_DOMAINS.has(domain);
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

function buildOtpMailContent(purpose, otp) {
  if (purpose === 'forgot_password') {
    return {
      subject: `Your forget password OTP: ${otp}`,
      text: `Your forget password OTP is ${otp}. It will expire in 1 minute.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 440px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px;">
          <h2 style="margin: 0 0 12px; color: #111315;">Plivqo Password Reset</h2>
          <p style="margin: 0 0 16px; color: #4b5563;">Your forget password OTP is below. Use it within 1 minute to reset your password:</p>
          <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; text-align: center; padding: 14px; background: #f3f4f6; border-radius: 10px; color: #111315;">
            ${otp}
          </div>
          <p style="margin: 16px 0 0; font-size: 13px; color: #6b7280;">This code expires in 1 minute. If you didn’t request a password reset, ignore this email.</p>
        </div>
      `
    };
  }

  return {
    subject: `Your Plivqo OTP Code: ${otp}`,
    text: `Your Plivqo verification code is ${otp}. It will expire in 1 minute.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 440px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px;">
        <h2 style="margin: 0 0 12px; color: #111315;">Plivqo Verification</h2>
        <p style="margin: 0 0 16px; color: #4b5563;">Use the 6-digit code below to complete your signup:</p>
        <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; text-align: center; padding: 14px; background: #f3f4f6; border-radius: 10px; color: #111315;">
          ${otp}
        </div>
        <p style="margin: 16px 0 0; font-size: 13px; color: #6b7280;">This code expires in 1 minute. If you didn’t request this, ignore this email.</p>
      </div>
    `
  };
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

async function ensureSecurityTables(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_otps (
      email TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'signup',
      otp_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      device_hash TEXT,
      fingerprint_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (email, purpose)
    );
  `;

  await sql`
    ALTER TABLE plivqo_otps
    ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'signup';
  `;

  await sql`
    ALTER TABLE plivqo_otps
    ADD COLUMN IF NOT EXISTS device_hash TEXT;
  `;

  await sql`
    ALTER TABLE plivqo_otps
    ADD COLUMN IF NOT EXISTS fingerprint_hash TEXT;
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_otp_rate_limits (
      rate_key TEXT PRIMARY KEY,
      window_start TIMESTAMPTZ NOT NULL,
      req_count INT NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
}

async function checkAndConsumeRateLimit(sql, rateKey) {
  const now = new Date();
  const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MS);

  const rows = await sql`
    SELECT rate_key, window_start, req_count
    FROM plivqo_otp_rate_limits
    WHERE rate_key = ${rateKey}
    LIMIT 1;
  `;

  if (!rows.length || new Date(rows[0].window_start) < windowStart) {
    await sql`
      INSERT INTO plivqo_otp_rate_limits (rate_key, window_start, req_count, updated_at)
      VALUES (${rateKey}, ${now.toISOString()}, 1, NOW())
      ON CONFLICT (rate_key)
      DO UPDATE SET
        window_start = EXCLUDED.window_start,
        req_count = 1,
        updated_at = NOW();
    `;
    return true;
  }

  if (Number(rows[0].req_count) >= MAX_REQUESTS_PER_WINDOW) {
    return false;
  }

  await sql`
    UPDATE plivqo_otp_rate_limits
    SET req_count = req_count + 1, updated_at = NOW()
    WHERE rate_key = ${rateKey};
  `;
  return true;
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
    const { emailUser, emailPass, databaseUrl, otpSecret } = getEnvConfig();
    if (!emailUser || !emailPass || !databaseUrl) {
      return res.status(500).json({ error: 'Server environment variables missing' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const purpose = normalizePurpose(body.purpose);
    const nonceHeader = String(req.headers['x-plivqo-nonce'] || body.nonce || '').trim();
    const deviceHash = String(body.deviceHash || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
    const fingerprintCredentialId = String(body.fingerprintCredentialId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 256);
    const fingerprintHash = fingerprintCredentialId ? sha256(fingerprintCredentialId) : null;

    if (!nonceHeader || !/^[a-zA-Z0-9_-]{12,64}$/.test(nonceHeader)) {
      return res.status(400).json({ error: 'Invalid request nonce' });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }

    if (isDisposableEmail(email)) {
      return res.status(400).json({ error: 'Temporary or disposable email is not allowed' });
    }

    const sql = neon(databaseUrl);
    await ensureSecurityTables(sql);

    const ipHash = sha256(getClientIp(req));
    const allowedIp = await checkAndConsumeRateLimit(sql, `ip:${ipHash}`);
    const allowedEmail = await checkAndConsumeRateLimit(sql, `email:${purpose}:${sha256(email)}`);

    if (!allowedIp || !allowedEmail) {
      return res.status(429).json({ error: 'Too many OTP requests. Try again in 1 minute.' });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashOtp(email, otp, purpose, otpSecret);
    const expiresAt = new Date(Date.now() + 60 * 1000);

    await sql`
      INSERT INTO plivqo_otps (email, purpose, otp_hash, expires_at, attempts, device_hash, fingerprint_hash, created_at)
      VALUES (${email}, ${purpose}, ${otpHash}, ${expiresAt.toISOString()}, 0, ${deviceHash || null}, ${fingerprintHash}, NOW())
      ON CONFLICT (email, purpose)
      DO UPDATE SET
        otp_hash = EXCLUDED.otp_hash,
        expires_at = EXCLUDED.expires_at,
        attempts = 0,
        device_hash = EXCLUDED.device_hash,
        fingerprint_hash = EXCLUDED.fingerprint_hash,
        created_at = NOW();
    `;

    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: emailUser,
        pass: emailPass
      }
    });

    const mail = buildOtpMailContent(purpose, otp);

    await transporter.sendMail({
      from: `"Plivqo" <${emailUser}>`,
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html
    });

    return res.status(200).json({
      ok: true,
      purpose,
      message: purpose === 'forgot_password' ? 'Your forget password OTP sent' : 'OTP sent',
      expiresIn: 60
    });
  } catch (err) {
    console.error('send-otp error:', err);
    return res.status(500).json({ error: 'Failed to send OTP' });
  }
}
