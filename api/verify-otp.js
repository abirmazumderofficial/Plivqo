import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);

function hashOtp(email, otp) {
  const secret = process.env.OTP_SECRET || process.env.GMAIL_APP_PASSWORD || 'plivqo-otp-secret';
  return crypto
    .createHmac('sha256', secret)
    .update(`${email}:${otp}`)
    .digest('hex');
}

function sanitizeUsername(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 30);
}

async function ensureUsersTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      lang TEXT NOT NULL DEFAULT 'en',
      email_verified BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const otp = String(req.body?.otp || '').replace(/\D/g, '').slice(0, 6);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const username = sanitizeUsername(req.body?.username);
    const lang = String(req.body?.lang || 'en').slice(0, 8);

    if (!email || otp.length !== 6) {
      return res.status(400).json({ error: 'Valid email and 6-digit OTP are required' });
    }

    const rows = await sql`
      SELECT email, otp_hash, expires_at, attempts
      FROM plivqo_otps
      WHERE email = ${email}
      LIMIT 1;
    `;

    if (!rows.length) {
      return res.status(400).json({ error: 'OTP not found or expired' });
    }

    const record = rows[0];

    if (new Date(record.expires_at).getTime() < Date.now()) {
      await sql`DELETE FROM plivqo_otps WHERE email = ${email};`;
      return res.status(400).json({ error: 'OTP expired' });
    }

    if (Number(record.attempts) >= 5) {
      await sql`DELETE FROM plivqo_otps WHERE email = ${email};`;
      return res.status(429).json({ error: 'Too many invalid attempts' });
    }

    const expectedHash = hashOtp(email, otp);
    const hashMatch =
      record.otp_hash.length === expectedHash.length &&
      crypto.timingSafeEqual(Buffer.from(record.otp_hash), Buffer.from(expectedHash));

    if (!hashMatch) {
      await sql`
        UPDATE plivqo_otps
        SET attempts = attempts + 1
        WHERE email = ${email};
      `;
      return res.status(400).json({ error: 'Invalid OTP' });
    }

    // OTP valid — remove it immediately so it cannot be reused
    await sql`DELETE FROM plivqo_otps WHERE email = ${email};`;

    await ensureUsersTable();

    // Check if user already exists by email
    const existing = await sql`
      SELECT id, name, username, email, lang
      FROM plivqo_users
      WHERE email = ${email}
      LIMIT 1;
    `;

    let user;
    if (existing.length > 0) {
      user = existing[0];
    } else {
      const finalName = name || email.split('@')[0];
      const baseUsername = username.length >= 3 ? username : sanitizeUsername(email.split('@')[0]) || 'user';
      const userId = crypto.randomUUID();

      // Ensure username uniqueness
      const taken = await sql`
        SELECT id FROM plivqo_users WHERE username = ${baseUsername} LIMIT 1;
      `;
      const finalUsername = taken.length > 0
        ? `${baseUsername.slice(0, 24)}_${crypto.randomInt(100, 999)}`
        : baseUsername;

      const inserted = await sql`
        INSERT INTO plivqo_users (id, name, username, email, lang, email_verified)
        VALUES (${userId}, ${finalName}, ${finalUsername}, ${email}, ${lang}, TRUE)
        RETURNING id, name, username, email, lang;
      `;
      user = inserted[0];
    }

    // Optional HTTP-only session cookie
    const sessionToken = crypto.randomBytes(24).toString('hex');
    res.setHeader(
      'Set-Cookie',
      `plivqo_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=2592000`
    );

    return res.status(200).json({
      ok: true,
      user,
      token: sessionToken
    });
  } catch (err) {
    console.error('verify-signup error:', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
}
