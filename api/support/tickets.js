import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';

const ALLOWED_ORIGINS = new Set([
  'https://plivqo.vercel.app',
  'https://autrobook.vercel.app'
]);

const VALID_TOPICS = new Set(['account', 'bug', 'privacy', 'other', 'general']);
const VALID_LANGS = new Set(['en', 'bn', 'hi', 'ar', 'es', 'fr', 'de', 'pt', 'ru', 'ja']);

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function parseCookies(req) {
  const header = String(req.headers.cookie || '');
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function applySecurityHeaders(req, res) {
  const origin = String(req.headers.origin || '').trim();
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Plivqo-User-Id');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

async function ensureSupportTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS plivqo_support_tickets (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      email TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT 'general',
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      lang TEXT NOT NULL DEFAULT 'en',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;

  await sql`
    ALTER TABLE plivqo_support_tickets
    ADD COLUMN IF NOT EXISTS user_id TEXT;
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_plivqo_support_tickets_user_id
    ON plivqo_support_tickets (user_id);
  `;

  await sql`
    ALTER TABLE plivqo_support_tickets ENABLE ROW LEVEL SECURITY;
  `;
}

async function resolveSessionUserId(sql, req) {
  const cookies = parseCookies(req);
  const token = String(cookies.plivqo_session || '').trim();
  if (!token) return '';
  try {
    const rows = await sql`
      SELECT user_id
      FROM plivqo_sessions
      WHERE token_hash = ${sha256(token)}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    return rows.length ? String(rows[0].user_id || '').trim() : '';
  } catch (_) {
    return '';
  }
}

export default async function handler(req, res) {
  applySecurityHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const databaseUrl = String(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || '').trim();
  if (!databaseUrl) {
    return res.status(500).json({ error: 'DATABASE_URL missing' });
  }

  try {
    const sql = neon(databaseUrl);
    await ensureSupportTable(sql);

    const sessionUserId = await resolveSessionUserId(sql, req);
    const headerUserId = String(req.headers['x-plivqo-user-id'] || '').trim().slice(0, 128);

    if (req.method === 'GET') {
      const queryUserId = String(req.query?.user_id || '').trim().slice(0, 128);
      const effectiveUserId = sessionUserId || queryUserId || headerUserId;
      const email = String(req.query?.email || '').trim().toLowerCase().slice(0, 120);

      let rows = [];
      if (effectiveUserId) {
        rows = await sql`
          SELECT id, user_id, email, topic, subject, message, lang, status, created_at
          FROM plivqo_support_tickets
          WHERE user_id = ${effectiveUserId}
          ORDER BY created_at DESC
          LIMIT 20;
        `;
      } else if (email && isValidEmail(email)) {
        rows = await sql`
          SELECT id, user_id, email, topic, subject, message, lang, status, created_at
          FROM plivqo_support_tickets
          WHERE email = ${email}
          ORDER BY created_at DESC
          LIMIT 20;
        `;
      } else {
        rows = await sql`
          SELECT id, user_id, email, topic, subject, message, lang, status, created_at
          FROM plivqo_support_tickets
          ORDER BY created_at DESC
          LIMIT 20;
        `;
      }

      return res.status(200).json({ ok: true, tickets: rows });
    }

    if (req.method === 'POST') {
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

      const bodyUserId = String(body.user_id || body.userId || '').trim().slice(0, 128);
      const effectiveUserId = sessionUserId || bodyUserId || headerUserId || null;

      const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
      const rawTopic = String(body.topic || 'general').trim().toLowerCase().slice(0, 40);
      const topic = VALID_TOPICS.has(rawTopic) ? rawTopic : 'general';
      const subject = String(body.subject || '').trim().replace(/[<>]/g, '').slice(0, 120);
      const message = String(body.message || '').trim().replace(/[<>]/g, '').slice(0, 2000);
      const rawLang = String(body.lang || 'en').trim().toLowerCase().split('-')[0];
      const lang = VALID_LANGS.has(rawLang) ? rawLang : 'en';

      if (!isValidEmail(email) || !subject || !message) {
        return res.status(400).json({ error: 'Missing or invalid required fields' });
      }

      const id = crypto.randomUUID();
      const inserted = await sql`
        INSERT INTO plivqo_support_tickets (
          id, user_id, email, topic, subject, message, lang, status
        )
        VALUES (
          ${id}, ${effectiveUserId}, ${email}, ${topic}, ${subject}, ${message}, ${lang}, 'open'
        )
        RETURNING id, user_id, email, topic, subject, message, lang, status, created_at;
      `;

      return res.status(201).json({ ok: true, ticket: inserted[0] });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('support tickets error:', err);
    return res.status(500).json({ error: 'Failed to process support ticket' });
  }
}
