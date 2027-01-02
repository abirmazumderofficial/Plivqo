const TIMEOUT_MS = 6500;

const SUPPORTED_LANGS = {
  en: 'English',
  bn: 'বাংলা',
  hi: 'हिन्दी',
  ar: 'العربية',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  pt: 'Português',
  ru: 'Русский',
  ja: '日本語'
};

const RTL_LANGS = new Set(['ar']);

function normalizeLangCode(raw) {
  const clean = String(raw || 'en').toLowerCase().trim();
  const base = clean.split('-')[0];
  if (SUPPORTED_LANGS[clean]) return clean;
  if (SUPPORTED_LANGS[base]) return base;
  return 'en';
}

function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function parseBody(req) {
  if (!req || !req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return {};
    }
  }
  return req.body;
}

function sanitizeUser(user) {
  if (!user || typeof user !== 'object') {
    return { id: '', name: 'Friend' };
  }
  const id = String(user.id || user.user_id || '').trim().slice(0, 120);
  const name = String(user.name || user.full_name || '').trim().slice(0, 80) || 'Friend';
  return { id, name };
}

function buildSystemPrompt({ lang, langLabel, tone, mirrorUserLanguage, user }) {
  const isRtl = RTL_LANGS.has(lang);
  const toneInstruction =
    tone === 'serious'
      ? 'Keep the tone clear, accurate, calm, and structured.'
      : 'Keep the tone friendly, natural, and concise.';

  const mirrorInstruction = mirrorUserLanguage
    ? `Prefer the user's message language if they clearly write in one of the supported languages (${Object.keys(SUPPORTED_LANGS).join(', ')}), otherwise reply in ${langLabel} (${lang}).`
    : `Reply naturally in ${langLabel} (${lang}).`;

  const dirInstruction = isRtl
    ? 'Format RTL text cleanly without broken punctuation.'
    : 'Use clean Markdown when helpful.';

  return [
    'You are Plivqo AI, a helpful, fast, and concise assistant inside the Plivqo app.',
    `Active user display name: ${user.name}.`,
    toneInstruction,
    mirrorInstruction,
    dirInstruction
  ].join(' ');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const startedAt = Date.now();

  try {
    const body = parseBody(req);
    const {
      messages = [],
      lang: rawLang = 'en',
      langLabel: rawLangLabel,
      tone = 'witty',
      mirrorUserLanguage = true,
      provider = 'auto', // 'auto' | 'fast' | 'gemini' | 'groq'
      user: rawUser
    } = body;

    const lang = normalizeLangCode(rawLang);
    const langLabel =
      typeof rawLangLabel === 'string' && rawLangLabel.trim()
        ? rawLangLabel.trim()
        : SUPPORTED_LANGS[lang];

    const safeTone = tone === 'serious' ? 'serious' : 'witty';
    const user = sanitizeUser(rawUser);

    const cleanMessages = Array.isArray(messages)
      ? messages
          .filter(
            (m) =>
              m &&
              (m.role === 'user' || m.role === 'assistant') &&
              typeof m.content === 'string'
          )
          .map((m) => ({
            role: m.role,
            content: m.content.trim().slice(0, 4000)
          }))
          .filter((m) => m.content.length > 0)
          .slice(-10) // কম হিস্ট্রি = দ্রুত রেসপন্স
      : [];

    if (!cleanMessages.length) {
      return res.status(400).json({ error: 'Messages are required' });
    }

    const systemPrompt = buildSystemPrompt({
      lang,
      langLabel,
      tone: safeTone,
      mirrorUserLanguage: Boolean(mirrorUserLanguage),
      user
    });

    const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
    const groqKey = (process.env.GROQ_API_KEY || '').trim();
    const geminiModel = (process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite').trim();
    const groqModel = (process.env.GROQ_MODEL || 'llama-3.1-8b-instant').trim();

    async function callGemini() {
      if (!geminiKey) throw new Error('GEMINI_API_KEY missing');

      const contents = cleanMessages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }));

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        geminiModel
      )}:generateContent?key=${encodeURIComponent(geminiKey)}`;

      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: safeTone === 'serious' ? 0.35 : 0.55,
            maxOutputTokens: 1024
          }
        })
      });

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data?.error?.message || `Gemini HTTP ${r.status}`);
      }

      const text =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';

      if (!text) throw new Error('Empty Gemini response');

      return {
        reply: text,
        provider: 'gemini',
        model: geminiModel,
        lang
      };
    }

    async function callGroq() {
      if (!groqKey) throw new Error('GROQ_API_KEY missing');

      const r = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: groqModel,
          temperature: safeTone === 'serious' ? 0.35 : 0.55,
          max_tokens: 1024,
          messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages]
        })
      });

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data?.error?.message || `Groq HTTP ${r.status}`);
      }

      const text = data?.choices?.[0]?.message?.content?.trim() || '';
      if (!text) throw new Error('Empty Groq response');

      return {
        reply: text,
        provider: 'groq',
        model: groqModel,
        lang
      };
    }

    function finalize(payload) {
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      return res.status(200).json({
        ...payload,
        elapsedSec,
        supportedLanguages: SUPPORTED_LANGS
      });
    }

    if (provider === 'gemini') {
      return finalize(await callGemini());
    }

    if (provider === 'groq') {
      return finalize(await callGroq());
    }

    // 'fast': সবচেয়ে দ্রুত উত্তর চাইলে Groq আগে, না পেলে Gemini
    if (provider === 'fast') {
      try {
        return finalize(await callGroq());
      } catch (groqErr) {
        const out = await callGemini();
        return finalize({ ...out, fallbackFrom: groqErr.message });
      }
    }

    // 'auto': Gemini আগে, টাইমআউট/এরর হলে Groq
    try {
      return finalize(await callGemini());
    } catch (geminiErr) {
      const out = await callGroq();
      return finalize({ ...out, fallbackFrom: geminiErr.message });
    }
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    return res.status(isAbort ? 504 : 500).json({
      error: isAbort ? 'AI request timed out' : (err?.message || 'AI request failed'),
      elapsedSec
    });
  }
}
