const TIMEOUT_MS = 6500;

function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (_) { return {}; }
  }
  return req.body;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const {
      messages = [],
      lang = 'en',
      langLabel = 'English',
      provider = 'auto' // 'auto' | 'fast' | 'gemini' | 'groq'
    } = parseBody(req);

    const cleanMessages = Array.isArray(messages)
      ? messages
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: m.content.trim() }))
          .filter((m) => m.content.length > 0)
          .slice(-10) // কম হিস্ট্রি = দ্রুত রেসপন্স
      : [];

    if (!cleanMessages.length) {
      return res.status(400).json({ error: 'Messages are required' });
    }

    const systemPrompt =
      `You are Plivqo AI, a helpful, concise assistant inside the Plivqo app. ` +
      `Reply naturally in ${langLabel} (${lang}). Use clean Markdown when helpful.`;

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

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.5,
            maxOutputTokens: 1024
          }
        })
      });

      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `Gemini HTTP ${r.status}`);

      const text =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';

      if (!text) throw new Error('Empty Gemini response');
      return { reply: text, provider: 'gemini', model: geminiModel };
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
          temperature: 0.5,
          max_tokens: 1024,
          messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages]
        })
      });

      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `Groq HTTP ${r.status}`);

      const text = data?.choices?.[0]?.message?.content?.trim() || '';
      if (!text) throw new Error('Empty Groq response');
      return { reply: text, provider: 'groq', model: groqModel };
    }

    if (provider === 'gemini') {
      return res.status(200).json(await callGemini());
    }
    if (provider === 'groq') {
      return res.status(200).json(await callGroq());
    }

    // 'fast' বা 'auto': সবচেয়ে দ্রুত উত্তর চাইলে Groq আগে, না পেলে Gemini
    if (provider === 'fast') {
      try {
        return res.status(200).json(await callGroq());
      } catch (groqErr) {
        const out = await callGemini();
        return res.status(200).json({ ...out, fallbackFrom: groqErr.message });
      }
    }

    // auto: Gemini আগে, টাইমআউট/এরর হলে Groq
    try {
      return res.status(200).json(await callGemini());
    } catch (geminiErr) {
      const out = await callGroq();
      return res.status(200).json({ ...out, fallbackFrom: geminiErr.message });
    }
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return res.status(isAbort ? 504 : 500).json({
      error: isAbort ? 'AI request timed out' : (err?.message || 'AI request failed')
    });
  }
}
