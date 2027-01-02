// api/plivqo-ai.js

const TIMEOUT_MS = 8500;
const SELF_HOSTED_TIMEOUT_MS = 4000;
const MEDIA_TIMEOUT_MS = 28000;

const SUPPORTED_LANGS = Object.freeze({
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
});

const RTL_LANGS = new Set(['ar']);

const DEFAULT_OWNER_PROFILE = Object.freeze({
  name: 'Abir Mazumder',
  role: 'Founder, Admin & CEO',
  father: 'Babul Mazumder',
  mother: 'Monika Mitra',
  country: 'Bangladesh',
  city: 'Dhaka',
  study: 'Dhaka Central University (B.Sc. Honours in Chemistry)'
});

const GEMINI_FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash'
];

const GROQ_FALLBACK_MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b'
];

const OPENROUTER_FALLBACK_MODELS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'qwen/qwen3-coder:free',
  'deepseek/deepseek-r1:free'
];

const POLLINATIONS_IMAGE_MODELS = ['flux', 'turbo'];
const DEFAULT_FAL_IMAGE_MODEL = 'fal-ai/flux/schnell';
const DEFAULT_FAL_VIDEO_MODEL = 'fal-ai/wan/v2.1/t2v';
const DEFAULT_SELF_HOSTED_MODEL = 'qwen2.5:7b';

function normalizeLangCode(raw) {
  const clean = String(raw || 'en').toLowerCase().trim();
  const base = clean.split('-')[0];
  if (SUPPORTED_LANGS[clean]) return clean;
  if (SUPPORTED_LANGS[base]) return base;
  return 'en';
}

function detectTextLang(text = '') {
  const s = String(text || '');
  if (/[\u0980-\u09FF]/.test(s)) return 'bn';
  if (/[\u0900-\u097F]/.test(s)) return 'hi';
  if (/[\u0600-\u06FF]/.test(s)) return 'ar';
  if (/[\u0400-\u04FF]/.test(s)) return 'ru';
  if (/[\u3040-\u30FF\u4E00-\u9FFF]/.test(s)) return 'ja';
  return '';
}

function normalizeChatEndpoint(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/chat/completions`;
  if (trimmed.endsWith('/api/chat')) return trimmed;
  return `${trimmed}/v1/chat/completions`;
}

function fetchWithTimeout(url, options = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function parseBody(req) {
  if (!req || req.body == null) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return {};
    }
  }
  if (typeof req.body === 'object') return req.body;
  return {};
}

function sanitizeUser(user) {
  if (!user || typeof user !== 'object') {
    return { id: '', name: DEFAULT_OWNER_PROFILE.name };
  }
  const id = String(user.id || user.user_id || '').trim().slice(0, 120);
  const name = String(user.name || user.full_name || '').trim().slice(0, 80) || DEFAULT_OWNER_PROFILE.name;
  return { id, name };
}

function sanitizeOwnerContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return DEFAULT_OWNER_PROFILE;
  return {
    name: String(ctx.name || DEFAULT_OWNER_PROFILE.name).trim(),
    role: String(ctx.role || DEFAULT_OWNER_PROFILE.role).trim(),
    father: String(ctx.father || DEFAULT_OWNER_PROFILE.father).trim(),
    mother: String(ctx.mother || DEFAULT_OWNER_PROFILE.mother).trim(),
    country: String(ctx.country || DEFAULT_OWNER_PROFILE.country).trim(),
    city: String(ctx.city || DEFAULT_OWNER_PROFILE.city).trim(),
    study: String(ctx.study || DEFAULT_OWNER_PROFILE.study).trim()
  };
}

function buildModelQueue(envModel, fallbacks) {
  const primary = String(envModel || '').trim();
  return [...new Set([...(primary ? [primary] : []), ...fallbacks])];
}

function isRetryableModelError(status, message = '') {
  const s = String(message).toLowerCase();
  return (
    status === 400 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    s.includes('does not exist') ||
    s.includes('not found') ||
    s.includes('decommissioned') ||
    s.includes('no longer supported') ||
    s.includes('do not have access') ||
    s.includes('quota') ||
    s.includes('rate limit') ||
    s.includes('no endpoints found')
  );
}

function stripThinkTags(text = '') {
  return String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function parseDataUrl(dataUrl = '') {
  const match = String(dataUrl).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  return { mimeType: match[1], base64: match[2] };
}

function detectMediaIntent(prompt = '', requestedMode = '', hasImageInput = false) {
  const mode = String(requestedMode || '').toLowerCase().trim();
  if (mode === 'video' || mode === 'image' || mode === 'audio' || mode === 'vision') return mode;
  if (hasImageInput) return 'vision';

  const p = String(prompt || '').toLowerCase();
  const audioHints = [
    'song', 'music', 'beat', 'audio', 'sing', 'melody',
    'গান', 'গান গেয়ে', 'গান শোনা', 'গান বানাও', 'মিউজিক', 'অডিও', 'সুর'
  ];
  if (mode === 'song' || audioHints.some((k) => p.includes(k))) {
    return 'audio';
  }

  const videoHints = [
    'video', 'reel', 'animation', 'animate', 'clip', 'movie', 'motion',
    'ভিডিও', 'রিল', 'অ্যানিমেশন', 'চলচ্চিত্র'
  ];
  if (videoHints.some((k) => p.includes(k))) return 'video';

  const imageHints = [
    'image', 'photo', 'picture', 'draw', 'generate image', 'wallpaper', 'thumbnail', 'art', 'illustration',
    'ছবি', 'ছবি আঁকো', 'ছবি বানাও', 'পিকচার', 'ওয়ালপেপার', 'থাম্বনেইল', 'আর্ট'
  ];
  if (imageHints.some((k) => p.includes(k))) return 'image';

  return 'text';
}

function enhanceMediaPrompt(prompt = '', kind = 'image') {
  const base = String(prompt || '').trim();
  if (!base) return base;
  if (kind === 'video') {
    return `${base}, smooth camera motion, cinematic lighting, high detail, 4k`;
  }
  return `${base}, crisp lighting, high detail, clean composition`;
}

function isModelMetaQuestion(prompt = '') {
  const p = String(prompt || '').toLowerCase();
  return [
    'তোমার মডেল', 'মডেল কত', 'কোন মডেল', 'what model', 'which model', 'your model'
  ].some((k) => p.includes(k));
}

function buildSystemPrompt({ lang, langLabel, tone, mirrorUserLanguage, user, ownerContext, extraInstruction, isSongIntent }) {
  const isRtl = RTL_LANGS.has(lang);
  const toneInstruction = tone === 'serious'
    ? 'Keep the tone clear, accurate, calm, and concise.'
    : 'Keep the tone smart, natural, warm, and concise without filler.';

  const mirrorInstruction = mirrorUserLanguage
    ? `Reply in the exact language of the user's latest message (${Object.keys(SUPPORTED_LANGS).join(', ')}); fallback to ${langLabel} (${lang}). Use clean, natural spelling.`
    : `Reply naturally in ${langLabel} (${lang}).`;

  const dirInstruction = isRtl
    ? 'Format RTL text cleanly.'
    : 'Use clean Markdown and code blocks when helpful.';

  const ownerNote =
    `Owner ref (only if asked): ${ownerContext.name} (${ownerContext.role}), Father: ${ownerContext.father}, ` +
    `Mother: ${ownerContext.mother}, Location: ${ownerContext.city}, ${ownerContext.country}, Study: ${ownerContext.study}.`;

  const songNote = isSongIntent
    ? 'When the user asks for a song, write clean rhythmic lyrics with Verse, Chorus, Bridge, tempo/BPM, and chord progression. Do not use garbled words.'
    : '';

  const parts = [
    'You are Plivqo AI inside the Plivqo app. Be direct, accurate, and fast.',
    `User: ${user.name}.`,
    toneInstruction,
    mirrorInstruction,
    dirInstruction,
    songNote,
    ownerNote
  ].filter(Boolean);

  if (typeof extraInstruction === 'string' && extraInstruction.trim()) {
    parts.push(extraInstruction.trim().slice(0, 800));
  }
  return parts.join(' ');
}

function writeSseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const selfHostedUrl = normalizeChatEndpoint(process.env.SELF_HOSTED_AI_URL || '');
  const selfHostedKey = String(process.env.SELF_HOSTED_AI_KEY || '').trim();
  const audioApiUrl = String(process.env.AUDIO_API_URL || '').trim();
  const audioApiKey = String(process.env.AUDIO_API_KEY || '').trim();
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const groqKey = String(process.env.GROQ_API_KEY || '').trim();
  const openrouterKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  const pollinationsKey = String(process.env.POLLINATIONS_API_KEY || '').trim();
  const falKey = String(process.env.FAL_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      alwaysOn: true,
      service: 'plivqo-ai',
      timestamp: new Date().toISOString(),
      supportedLanguages: SUPPORTED_LANGS,
      features: ['text', 'vision', 'image', 'video', 'audio_hook', 'sse_stream', 'prompt_enhancer'],
      configured: {
        self_hosted: Boolean(selfHostedUrl),
        self_hosted_key: Boolean(selfHostedKey),
        audio_api: Boolean(audioApiUrl),
        gemini: Boolean(geminiKey),
        groq: Boolean(groqKey),
        openrouter: Boolean(openrouterKey),
        pollinations: Boolean(pollinationsKey),
        fal: Boolean(falKey)
      },
      providers: {
        text: ['groq', 'gemini', 'self_hosted', 'openrouter'],
        vision: ['gemini'],
        image: ['pollinations', 'fal'],
        video: ['fal'],
        audio: ['audio_api']
      }
    });
  }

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
      provider = 'auto',
      mode: requestedMode = '',
      mediaOptions = {},
      imageData = '',
      stream = false,
      user: rawUser,
      ownerContext: rawOwnerContext,
      systemInstruction: extraInstruction = ''
    } = body;

    const safeTone = tone === 'serious' ? 'serious' : 'witty';
    const user = sanitizeUser(rawUser);
    const ownerContext = sanitizeOwnerContext(rawOwnerContext);

    const cleanMessages = Array.isArray(messages)
      ? messages
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 4000) }))
          .filter((m) => m.content.length > 0)
          .slice(-8)
      : [];

    if (!cleanMessages.length) {
      return res.status(400).json({ error: 'Messages are required' });
    }

    const latestUserPrompt = [...cleanMessages].reverse().find((m) => m.role === 'user')?.content || '';
    const detectedLang = detectTextLang(latestUserPrompt);
    const lang = normalizeLangCode(detectedLang || rawLang);
    const langLabel = typeof rawLangLabel === 'string' && rawLangLabel.trim() && !detectedLang
      ? rawLangLabel.trim()
      : SUPPORTED_LANGS[lang];

    const parsedImage = parseDataUrl(imageData);
    const mediaIntent = detectMediaIntent(latestUserPrompt, requestedMode, Boolean(parsedImage));
    const isSongIntent = mediaIntent === 'audio' || String(requestedMode).toLowerCase() === 'song';

    const finalize = (payload) => {
      if (res.headersSent) return;
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
      const enriched = {
        ...payload,
        elapsedSec,
        supportedLanguages: SUPPORTED_LANGS,
        modelInfo: payload.provider ? `${payload.provider} (${payload.model || 'auto'})` : undefined
      };
      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Connection', 'keep-alive');
        const reply = String(enriched.reply || '');
        const step = 120;
        for (let i = 0; i < reply.length; i += step) {
          writeSseChunk(res, { delta: reply.slice(i, i + step) });
        }
        writeSseChunk(res, { done: true, payload: enriched });
        return res.end();
      }
      return res.status(200).json(enriched);
    };

    async function callPollinationsImage(prompt) {
      const width = Number(mediaOptions?.width) || 1024;
      const height = Number(mediaOptions?.height) || 1024;
      const models = buildModelQueue(process.env.POLLINATIONS_IMAGE_MODEL, POLLINATIONS_IMAGE_MODELS);
      const finalPrompt = enhanceMediaPrompt(prompt, 'image');
      let lastErr = null;

      for (const model of models) {
        try {
          const url = `https://gen.pollinations.ai/image/${encodeURIComponent(finalPrompt)}?model=${encodeURIComponent(model)}&width=${width}&height=${height}&nologo=true`;
          const headers = {};
          if (pollinationsKey) headers.Authorization = `Bearer ${pollinationsKey}`;

          const r = await fetchWithTimeout(url, { method: 'GET', headers }, MEDIA_TIMEOUT_MS);
          if (!r.ok) {
            const errTxt = await r.text().catch(() => '');
            lastErr = new Error(errTxt || `Pollinations HTTP ${r.status}`);
            continue;
          }
          const contentType = r.headers.get('content-type') || 'image/jpeg';
          if (!contentType.startsWith('image/')) {
            lastErr = new Error(`Unexpected Pollinations content-type: ${contentType}`);
            continue;
          }
          const arrBuf = await r.arrayBuffer();
          const base64 = Buffer.from(arrBuf).toString('base64');
          const dataUrl = `data:${contentType};base64,${base64}`;
          return {
            type: 'image',
            mediaUrl: dataUrl,
            reply: `![Generated Image](${dataUrl})`,
            provider: 'pollinations',
            model,
            lang
          };
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr || new Error('All Pollinations image models failed');
    }

    async function callFalImage(prompt) {
      if (!falKey) throw new Error('FAL_KEY missing');
      const model = String(process.env.FAL_IMAGE_MODEL || DEFAULT_FAL_IMAGE_MODEL).trim();
      const r = await fetchWithTimeout(`https://fal.run/${model}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${falKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          prompt: enhanceMediaPrompt(prompt, 'image'),
          image_size: mediaOptions?.imageSize || 'square_hd',
          num_inference_steps: 4,
          enable_safety_checker: true
        })
      }, MEDIA_TIMEOUT_MS);

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data?.detail || data?.error || `fal image HTTP ${r.status}`);
      }
      const mediaUrl = data?.images?.[0]?.url || data?.image?.url || '';
      if (!mediaUrl) throw new Error('Empty fal image URL');
      return {
        type: 'image',
        mediaUrl,
        reply: `![Generated Image](${mediaUrl})`,
        provider: 'fal',
        model,
        lang
      };
    }

    async function callFalVideo(prompt) {
      if (!falKey) throw new Error('FAL_KEY missing');
      const model = String(process.env.FAL_VIDEO_MODEL || DEFAULT_FAL_VIDEO_MODEL).trim();
      const r = await fetchWithTimeout(`https://fal.run/${model}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${falKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          prompt: enhanceMediaPrompt(prompt, 'video'),
          aspect_ratio: mediaOptions?.aspectRatio || '16:9'
        })
      }, MEDIA_TIMEOUT_MS);

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data?.detail || data?.error || `fal video HTTP ${r.status}`);
      }
      const mediaUrl = data?.video?.url || data?.output?.url || data?.url || '';
      if (!mediaUrl) throw new Error('Empty fal video URL');
      return {
        type: 'video',
        mediaUrl,
        reply: `[Watch Generated Video](${mediaUrl})`,
        provider: 'fal',
        model,
        lang
      };
    }

    async function callAudioApi(prompt) {
      if (!audioApiUrl) throw new Error('AUDIO_API_URL missing');
      const headers = { 'Content-Type': 'application/json' };
      if (audioApiKey) headers.Authorization = `Bearer ${audioApiKey}`;
      const r = await fetchWithTimeout(audioApiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt, lang, mode: isSongIntent ? 'song' : 'voice' })
      }, MEDIA_TIMEOUT_MS);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error || `Audio HTTP ${r.status}`);
      const mediaUrl = String(data?.audioUrl || data?.url || '').trim();
      if (!mediaUrl) throw new Error('Empty audio URL');
      return {
        type: 'audio',
        audioUrl: mediaUrl,
        mediaUrl,
        reply: `🎵 [Listen Generated Song](${mediaUrl})`,
        provider: 'audio_api',
        model: data?.model || 'custom-audio',
        lang
      };
    }

    if (mediaIntent === 'image') {
      const mediaErrors = {};
      const imgOrder = provider === 'fal' ? ['fal', 'pollinations'] : ['pollinations', 'fal'];
      for (const p of imgOrder) {
        try {
          const out = p === 'fal'
            ? await callFalImage(latestUserPrompt)
            : await callPollinationsImage(latestUserPrompt);
          if (Object.keys(mediaErrors).length) out.fallbackFrom = mediaErrors;
          return finalize(out);
        } catch (e) {
          mediaErrors[p] = e?.message || String(e);
        }
      }
      return res.status(502).json({
        error: 'All image providers failed',
        details: mediaErrors,
        elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
      });
    }

    if (mediaIntent === 'video') {
      try {
        const out = await callFalVideo(latestUserPrompt);
        return finalize(out);
      } catch (e) {
        return res.status(502).json({
          error: 'Video provider failed',
          details: { fal: e?.message || String(e) },
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
        });
      }
    }

    let generatedAudio = null;
    if (mediaIntent === 'audio' && audioApiUrl) {
      try {
        generatedAudio = await callAudioApi(latestUserPrompt);
      } catch (_) {
        generatedAudio = null;
      }
    }

    const systemPrompt = buildSystemPrompt({
      lang,
      langLabel,
      tone: safeTone,
      mirrorUserLanguage: Boolean(mirrorUserLanguage),
      user,
      ownerContext,
      isSongIntent,
      extraInstruction: isModelMetaQuestion(latestUserPrompt)
        ? `${extraInstruction} Answer concisely using your actual routed provider/model stack.`
        : extraInstruction
    });

    if (!selfHostedUrl && !geminiKey && !groqKey && !openrouterKey) {
      if (generatedAudio) return finalize(generatedAudio);
      return res.status(500).json({
        error: 'SELF_HOSTED_AI_URL, GEMINI_API_KEY, GROQ_API_KEY, and OPENROUTER_API_KEY are all missing in environment variables',
        elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
      });
    }

    const geminiModels = buildModelQueue(process.env.GEMINI_MODEL, GEMINI_FALLBACK_MODELS);
    const groqModels = buildModelQueue(process.env.GROQ_MODEL, GROQ_FALLBACK_MODELS);
    const openrouterModels = buildModelQueue(process.env.OPENROUTER_MODEL, OPENROUTER_FALLBACK_MODELS);

    async function callSelfHosted() {
      if (!selfHostedUrl) throw new Error('SELF_HOSTED_AI_URL missing');
      const model = String(process.env.SELF_HOSTED_AI_MODEL || DEFAULT_SELF_HOSTED_MODEL).trim();
      const headers = { 'Content-Type': 'application/json' };
      if (selfHostedKey) headers.Authorization = `Bearer ${selfHostedKey}`;

      const isOllamaNative = selfHostedUrl.endsWith('/api/chat');
      const payload = isOllamaNative
        ? {
            model,
            stream: false,
            messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages],
            options: { temperature: safeTone === 'serious' ? 0.3 : 0.65 }
          }
        : {
            model,
            temperature: safeTone === 'serious' ? 0.3 : 0.65,
            max_tokens: 1024,
            messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages]
          };

      const r = await fetchWithTimeout(selfHostedUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      }, SELF_HOSTED_TIMEOUT_MS);

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data?.error?.message || data?.error || `Self-hosted HTTP ${r.status}`);
      }
      const rawText = data?.choices?.[0]?.message?.content || data?.message?.content || data?.response || '';
      const text = stripThinkTags(rawText);
      if (!text) throw new Error('Empty self-hosted response');
      return { type: 'text', reply: text, provider: 'self_hosted', model, lang };
    }

    async function callGemini() {
      if (!geminiKey) throw new Error('GEMINI_API_KEY missing');
      const contents = cleanMessages.map((m, idx) => {
        const isLastUser = idx === cleanMessages.length - 1 && m.role === 'user';
        const parts = [{ text: m.content }];
        if (isLastUser && parsedImage) {
          parts.push({ inlineData: { mimeType: parsedImage.mimeType, data: parsedImage.base64 } });
        }
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts
        };
      });

      let lastErr = null;
      for (const model of geminiModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
          const r = await fetchWithTimeout(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents,
              generationConfig: {
                temperature: safeTone === 'serious' ? 0.3 : 0.65,
                maxOutputTokens: 1024
              }
            })
          }, TIMEOUT_MS);
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            const msg = data?.error?.message || `Gemini HTTP ${r.status}`;
            lastErr = new Error(msg);
            if (isRetryableModelError(r.status, msg)) continue;
            throw lastErr;
          }
          const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
          const text = stripThinkTags(rawText);
          if (!text) {
            lastErr = new Error('Empty Gemini response');
            continue;
          }
          return { type: parsedImage ? 'vision' : 'text', reply: text, provider: 'gemini', model, lang };
        } catch (e) {
          lastErr = e;
          if (e?.name === 'AbortError') continue;
        }
      }
      throw lastErr || new Error('All Gemini models failed');
    }

    async function callGroq() {
      if (!groqKey) throw new Error('GROQ_API_KEY missing');
      let lastErr = null;
      for (const model of groqModels) {
        try {
          const r = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${groqKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model,
              temperature: safeTone === 'serious' ? 0.3 : 0.65,
              max_tokens: 1024,
              messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages]
            })
          }, TIMEOUT_MS);
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            const msg = data?.error?.message || `Groq HTTP ${r.status}`;
            lastErr = new Error(msg);
            if (isRetryableModelError(r.status, msg)) continue;
            throw lastErr;
          }
          const rawText = data?.choices?.[0]?.message?.content || '';
          const text = stripThinkTags(rawText);
          if (!text) {
            lastErr = new Error('Empty Groq response');
            continue;
          }
          return { type: 'text', reply: text, provider: 'groq', model, lang };
        } catch (e) {
          lastErr = e;
          if (e?.name === 'AbortError') continue;
        }
      }
      throw lastErr || new Error('All Groq models failed');
    }

    async function callOpenRouter() {
      if (!openrouterKey) throw new Error('OPENROUTER_API_KEY missing');
      const referer = req.headers?.origin || (req.headers?.host ? `https://${req.headers.host}` : 'https://plivqo.vercel.app');
      let lastErr = null;
      for (const model of openrouterModels) {
        try {
          const r = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${openrouterKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': referer,
              'X-Title': 'Plivqo AI'
            },
            body: JSON.stringify({
              model,
              temperature: safeTone === 'serious' ? 0.3 : 0.65,
              max_tokens: 1024,
              messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages]
            })
          }, TIMEOUT_MS);
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            const msg = data?.error?.message || `OpenRouter HTTP ${r.status}`;
            lastErr = new Error(msg);
            if (isRetryableModelError(r.status, msg)) continue;
            throw lastErr;
          }
          const rawText = data?.choices?.[0]?.message?.content || '';
          const text = stripThinkTags(rawText);
          if (!text) {
            lastErr = new Error('Empty OpenRouter response');
            continue;
          }
          return { type: 'text', reply: text, provider: 'openrouter', model, lang };
        } catch (e) {
          lastErr = e;
          if (e?.name === 'AbortError') continue;
        }
      }
      throw lastErr || new Error('All OpenRouter models failed');
    }

    if (parsedImage) {
      return finalize(await callGemini());
    }

    const errors = {};
    const safeProvider = ['auto', 'fast', 'self_hosted', 'gemini', 'groq', 'openrouter'].includes(provider)
      ? provider
      : 'auto';

    if (safeProvider === 'self_hosted') {
      const out = await callSelfHosted();
      if (generatedAudio) { out.audioUrl = generatedAudio.audioUrl; out.type = 'audio'; }
      return finalize(out);
    }
    if (safeProvider === 'gemini') {
      const out = await callGemini();
      if (generatedAudio) { out.audioUrl = generatedAudio.audioUrl; out.type = 'audio'; }
      return finalize(out);
    }
    if (safeProvider === 'groq') {
      const out = await callGroq();
      if (generatedAudio) { out.audioUrl = generatedAudio.audioUrl; out.type = 'audio'; }
      return finalize(out);
    }
    if (safeProvider === 'openrouter') {
      const out = await callOpenRouter();
      if (generatedAudio) { out.audioUrl = generatedAudio.audioUrl; out.type = 'audio'; }
      return finalize(out);
    }

    const order = selfHostedUrl
      ? (safeProvider === 'fast'
          ? ['self_hosted', 'groq', 'openrouter', 'gemini']
          : ['groq', 'self_hosted', 'gemini', 'openrouter'])
      : ['groq', 'gemini', 'openrouter'];

    const callers = {
      self_hosted: callSelfHosted,
      gemini: callGemini,
      groq: callGroq,
      openrouter: callOpenRouter
    };

    for (const p of order) {
      try {
        const out = await callers[p]();
        if (Object.keys(errors).length) out.fallbackFrom = errors;
        if (generatedAudio) {
          out.audioUrl = generatedAudio.audioUrl;
          out.type = 'audio';
        }
        return finalize(out);
      } catch (e) {
        errors[p] = e?.message || String(e);
      }
    }

    if (generatedAudio) return finalize(generatedAudio);

    return res.status(502).json({
      error: 'All AI providers failed',
      details: errors,
      elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
    });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    if (res.headersSent) return res.end();
    return res.status(isAbort ? 504 : 500).json({
      error: isAbort ? 'AI request timed out' : (err?.message || 'AI request failed'),
      elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1))
    });
  }
}

export default handler;
