const TIMEOUT_MS = 15000; 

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

const DEFAULT_OWNER_PROFILE = Object.freeze({ 
  name: 'Abir Mazumder', 
  role: 'Founder, Admin & CEO', 
  father: 'Babul Mazumder', 
  mother: 'Monika Mitra', 
  country: 'Bangladesh', 
  city: 'Dhaka', 
  study: 'Dhaka Central University (B.Sc. Honours in Chemistry)' 
}); 

// Gemini মডেল - আপডেটেড
const GEMINI_FALLBACK_MODELS = [ 
  'gemini-2.5-flash', 
  'gemini-2.5-flash-lite', 
  'gemini-2.0-flash' 
]; 

// Groq মডেল - FIXED: llama-3.3 বাদ দিয়ে নতুন মডেল দিলাম
const GROQ_FALLBACK_MODELS = [ 
  'llama-3.1-70b-versatile', // আগের 3.3 ছিল
  'llama-3.1-8b-instant', 
  'qwen/qwen3-32b', 
  'gemma2-9b-it',
  'deepseek-r1-distill-llama-70b' // নতুন অ্যাড
]; 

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
  const primary = (envModel || '').trim(); 
  return [...new Set([...(primary ? [primary] : []), ...fallbacks])]; 
} 

function isModelUnavailableError(message = '') { 
  const s = String(message).toLowerCase(); 
  return ( 
    s.includes('does not exist') || 
    s.includes('not found') || 
    s.includes('decommissioned') || 
    s.includes('no longer supported') || 
    s.includes('do not have access') 
  ); 
} 

function buildSystemPrompt({ lang, langLabel, tone, mirrorUserLanguage, user, ownerContext, extraInstruction }) { 
  const isRtl = RTL_LANGS.has(lang); 
  const toneInstruction = tone === 'serious' 
    ? 'Keep the tone clear, accurate, calm, and well-structured.' 
    : 'Keep the tone smart, natural, helpful, and conversational without forced templates.'; 
  
  const mirrorInstruction = mirrorUserLanguage 
    ? `Always reply in the exact language of the user's latest message (supporting ${Object.keys(SUPPORTED_LANGS).join(', ')}); fallback to ${langLabel} (${lang}) only if ambiguous.` 
    : `Reply naturally in ${langLabel} (${lang}).`; 
  
  const dirInstruction = isRtl 
    ? 'Format RTL text cleanly without broken punctuation.' 
    : 'Use clean Markdown and code blocks when helpful.'; 
  
  const ownerNote = `Plivqo owner/admin reference (use ONLY if asked about founder, CEO, admin, owner, parents, study, or location): ` + 
    `${ownerContext.name} (${ownerContext.role}), Father: ${ownerContext.father}, Mother: ${ownerContext.mother}, ` + 
    `Location: ${ownerContext.city}, ${ownerContext.country}, Study: ${ownerContext.study}.`; 
  
  const parts = [ 
    'You are Plivqo AI, a smart, accurate, and versatile assistant inside the Plivqo app. Answer any question directly—general knowledge, coding, math, writing, casual chat, or personal questions.', 
    `Active user display name: ${user.name}.`, 
    toneInstruction, 
    mirrorInstruction, 
    dirInstruction, 
    ownerNote 
  ]; 
  
  if (typeof extraInstruction === 'string' && extraInstruction.trim()) { 
    parts.push(extraInstruction.trim().slice(0, 1200)); 
  } 
  return parts.join(' '); 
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
      user: rawUser, 
      ownerContext: rawOwnerContext, 
      systemInstruction: extraInstruction = '' 
    } = body; 
    
    const lang = normalizeLangCode(rawLang); 
    const langLabel = typeof rawLangLabel === 'string' && rawLangLabel.trim() ? rawLangLabel.trim() : SUPPORTED_LANGS[lang]; 
    const safeTone = tone === 'serious' ? 'serious' : 'witty'; 
    const user = sanitizeUser(rawUser); 
    const ownerContext = sanitizeOwnerContext(rawOwnerContext); 
    
    const cleanMessages = Array.isArray(messages) ? messages 
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') 
      .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 6000) })) 
      .filter((m) => m.content.length > 0) 
      .slice(-16) 
      : []; 
    
    if (!cleanMessages.length) { 
      return res.status(400).json({ error: 'Messages are required' }); 
    } 
    
    const systemPrompt = buildSystemPrompt({ lang, langLabel, tone: safeTone, mirrorUserLanguage: Boolean(mirrorUserLanguage), user, ownerContext, extraInstruction }); 
    const geminiKey = (process.env.GEMINI_API_KEY || '').trim(); 
    const groqKey = (process.env.GROQ_API_KEY || '').trim(); 
    const geminiModels = buildModelQueue(process.env.GEMINI_MODEL, GEMINI_FALLBACK_MODELS); 
    const groqModels = buildModelQueue(process.env.GROQ_MODEL, GROQ_FALLBACK_MODELS); 

    // Gemini কল
    async function callGemini() { 
      if (!geminiKey) throw new Error('GEMINI_API_KEY missing'); 
      const contents = cleanMessages.map((m) => ({ 
        role: m.role === 'assistant' ? 'model' : 'user', 
        parts: [{ text: m.content }] 
      })); 
      
      let lastErr = null; 
      for (const model of geminiModels) { 
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`; 
        const r = await fetchWithTimeout(url, { 
          method: 'POST', 
          headers: { 'Content-Type': 'application/json' }, 
          body: JSON.stringify({ 
            systemInstruction: { parts: [{ text: systemPrompt }] }, 
            contents, 
            generationConfig: { 
              temperature: safeTone === 'serious' ? 0.3 : 0.65, 
              maxOutputTokens: 2048 
            } 
          }) 
        }); 
        const data = await r.json().catch(() => ({})); 
        if (!r.ok) { 
          const msg = data?.error?.message || `Gemini HTTP ${r.status}`; 
          lastErr = new Error(msg); 
          if (isModelUnavailableError(msg) || r.status === 404) continue; 
          throw lastErr; 
        } 
        const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim() || ''; 
        if (!text) { 
          lastErr = new Error('Empty Gemini response'); 
          continue; 
        } 
        return { reply: text, provider: 'gemini', model, lang }; 
      } 
      throw lastErr || new Error('All Gemini models failed'); 
    } 

    // Groq কল
    async function callGroq() { 
      if (!groqKey) throw new Error('GROQ_API_KEY missing'); 
      let lastErr = null; 
      for (const model of groqModels) { 
        const r = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', { 
          method: 'POST', 
          headers: { 
            Authorization: `Bearer ${groqKey}`, 
            'Content-Type': 'application/json' 
          }, 
          body: JSON.stringify({ 
            model, 
            temperature: safeTone === 'serious' ? 0.3 : 0.65, 
            max_tokens: 2048, 
            messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages] 
          }) 
        }); 
        const data = await r.json().catch(() => ({})); 
        if (!r.ok) { 
          const msg = data?.error?.message || `Groq HTTP ${r.status}`; 
          lastErr = new Error(msg); 
          if (isModelUnavailableError(msg) || r.status === 404 || r.status === 400) continue; 
          throw lastErr; 
        } 
        const text = data?.choices?.[0]?.message?.content?.trim() || ''; 
        if (!text) { 
          lastErr = new Error('Empty Groq response'); 
          continue; 
        } 
        return { reply: text, provider: 'groq', model, lang }; 
      } 
      throw lastErr || new Error('All Groq models failed'); 
    } 
    
    function finalize(payload) { 
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1)); 
      return res.status(200).json({ ...payload, elapsedSec, supportedLanguages: SUPPORTED_LANGS }); 
    } 

    // Provider Logic
    if (provider === 'gemini') { 
      return finalize(await callGemini()); 
    } 
    if (provider === 'groq') { 
      return finalize(await callGroq()); 
    } 
    if (provider === 'fast') { 
      try { 
        return finalize(await callGroq()); 
      } catch (groqErr) { 
        const out = await callGemini(); 
        return finalize({ ...out, fallbackFrom: groqErr.message }); 
      } 
    } 
    
    // Default: Gemini first, then Groq fallback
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
