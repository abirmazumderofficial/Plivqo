import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function hashOtp(email, otp) {
  const secret = process.env.OTP_SECRET || process.env.GMAIL_APP_PASSWORD || 'plivqo-otp-secret';
  return crypto
    .createHmac('sha256', secret)
    .update(`${email}:${otp}`)
    .digest('hex');
}

async function ensureOtpTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_otps (
      email TEXT PRIMARY KEY,
      otp_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }

    if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD || !process.env.DATABASE_URL) {
      return res.status(500).json({ error: 'Server environment variables missing' });
    }

    await ensureOtpTable();

    // 6-digit cryptographically secure OTP
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashOtp(email, otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Save or overwrite existing OTP for this email
    await sql`
      INSERT INTO plivqo_otps (email, otp_hash, expires_at, attempts, created_at)
      VALUES (${email}, ${otpHash}, ${expiresAt.toISOString()}, 0, NOW())
      ON CONFLICT (email)
      DO UPDATE SET
        otp_hash = EXCLUDED.otp_hash,
        expires_at = EXCLUDED.expires_at,
        attempts = 0,
        created_at = NOW();
    `;

    // Send email via Gmail App Password
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    });

    await transporter.sendMail({
      from: `"Plivqo" <${process.env.GMAIL_USER}>`,
      to: email,
      subject: `Your Plivqo OTP Code: ${otp}`,
      text: `Your Plivqo verification code is ${otp}. It will expire in 10 minutes.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 440px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px;">
          <h2 style="margin: 0 0 12px; color: #111315;">Plivqo Verification</h2>
          <p style="margin: 0 0 16px; color: #4b5563;">Use the 6-digit code below to complete your signup:</p>
          <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; text-align: center; padding: 14px; background: #f3f4f6; border-radius: 10px; color: #111315;">
            ${otp}
          </div>
          <p style="margin: 16px 0 0; font-size: 13px; color: #6b7280;">This code expires in 10 minutes. If you didn’t request this, ignore this email.</p>
        </div>
      `
    });

    return res.status(200).json({ ok: true, message: 'OTP sent' });
  } catch (err) {
    console.error('send-otp error:', err);
    return res.status(500).json({ error: 'Failed to send OTP' });
  }
}
