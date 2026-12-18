// Serverless LLM proxy for the AI voice sales bot.
//
// Works with whichever provider key is present in the Vercel environment:
//   GEMINI_API_KEY (or GOOGLE_API_KEY)  -> Google Gemini
//   OPENAI_API_KEY                      -> OpenAI
//   ANTHROPIC_API_KEY                   -> Anthropic Claude
//
// The browser never sees the key. For quick local testing you may instead send
// your own key with the x-api-key / x-provider headers.

const MODELS = {
  google: [
    process.env.GEMINI_MODEL,
    'gemini-flash-latest',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
  ],
  openai: [
    process.env.OPENAI_MODEL,
    'gpt-4o-mini',
    'gpt-4.1-mini',
  ],
  anthropic: [
    process.env.ANTHROPIC_MODEL,
    'claude-sonnet-4-5',
    'claude-3-5-sonnet-latest',
    'claude-3-5-haiku-latest',
  ],
};

// The server's own key always wins. A key sent from the browser is only a
// fallback for local testing, so a stale one saved in someone's browser can
// never break a correctly configured deployment.
function pickProvider(req) {
  if (process.env.GEMINI_API_KEY) return { provider: 'google', key: process.env.GEMINI_API_KEY };
  if (process.env.GOOGLE_API_KEY) return { provider: 'google', key: process.env.GOOGLE_API_KEY };
  if (process.env.OPENAI_API_KEY) return { provider: 'openai', key: process.env.OPENAI_API_KEY };
  if (process.env.ANTHROPIC_API_KEY) return { provider: 'anthropic', key: process.env.ANTHROPIC_API_KEY };

  const headerKey = req.headers['x-api-key'];
  const headerProvider = req.headers['x-provider'];
  if (headerKey && headerProvider && MODELS[headerProvider]) {
    return { provider: headerProvider, key: String(headerKey) };
  }
  return null;
}

function modelsFor(provider) {
  return MODELS[provider].filter(Boolean);
}

// Google renames its models often, so a hard-coded list goes stale. When every
// name we know is rejected, ask the key which models it can actually use and
// cache the answer for the life of the warm function instance.
let googleDiscovered = null;

async function discoverGoogleModels(key) {
  if (googleDiscovered) return googleDiscovered;
  try {
    const r = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' +
        encodeURIComponent(key)
    );
    if (!r.ok) return [];
    const data = await r.json();
    const usable = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((n) => n && !/vision|embedding|aqa|image|tts|live|thinking/i.test(n));

    // Prefer a flash-class model: fast and cheap, which suits a live call.
    const score = (n) => {
      let s = 0;
      if (/flash/i.test(n)) s -= 20;
      if (/lite/i.test(n)) s -= 2;
      if (/latest/i.test(n)) s -= 5;
      if (/preview|exp/i.test(n)) s += 10;
      if (/pro/i.test(n)) s += 5;
      return s;
    };
    googleDiscovered = usable.sort((a, b) => score(a) - score(b)).slice(0, 6);
    return googleDiscovered;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- providers

async function callGoogle({ key, model, system, messages, maxTokens, json }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: {
      maxOutputTokens: maxTokens,
      temperature: json ? 0.2 : 0.75,
      ...(json ? { responseMimeType: 'application/json' } : {}),
    },
  };
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw httpError(r.status, data);
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('').trim();
}

async function callOpenAI({ key, model, system, messages, maxTokens, json }) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: json ? 0.2 : 0.75,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages: [{ role: 'system', content: system }, ...messages],
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw httpError(r.status, data);
  return (data?.choices?.[0]?.message?.content || '').trim();
}

async function callAnthropic({ key, model, system, messages, maxTokens, json }) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: json ? 0.2 : 0.75,
      system,
      messages,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw httpError(r.status, data);
  return (data?.content || []).map((b) => b.text || '').join('').trim();
}

function httpError(status, data) {
  const err = new Error(
    data?.error?.message || data?.message || `Upstream error ${status}`
  );
  err.status = status;
  return err;
}

const CALLERS = { google: callGoogle, openai: callOpenAI, anthropic: callAnthropic };

// Model names drift between provider releases. If a model is rejected as
// unknown, fall through to the next one rather than failing the call.
function isModelProblem(err) {
  if (err.status === 404) return true;
  if (err.status !== 400) return false;
  return /model|not found|does not exist|unsupported/i.test(err.message || '');
}

// Free-tier Gemini returns 503 "high demand" and 429 constantly. Both mean
// "this model, right now" — another model or another moment usually works,
// so these fall through to the next candidate instead of failing the call.
function isBusy(err) {
  if (err.status === 503 || err.status === 429) return true;
  return /high demand|overload|unavailable|try again later|rate limit|quota/i.test(
    err.message || ''
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function generate(opts) {
  const caller = CALLERS[opts.provider];
  let candidates = modelsFor(opts.provider);

  // A model discovered on an earlier request is known-good: try it first.
  if (opts.provider === 'google' && googleDiscovered && googleDiscovered.length) {
    candidates = [...googleDiscovered, ...candidates.filter((c) => !googleDiscovered.includes(c))];
  }

  let last;
  let sawBusy = false;

  const attempt = async (model) => {
    try {
      return { text: await caller({ ...opts, model }), model };
    } catch (err) {
      last = err;
      if (isBusy(err)) { sawBusy = true; return null; }
      if (isModelProblem(err)) return null;
      throw err;
    }
  };

  for (const model of candidates) {
    const ok = await attempt(model);
    if (ok) return ok;
  }

  // Every name we knew failed. Ask Google what this key can actually use.
  if (opts.provider === 'google') {
    const found = await discoverGoogleModels(opts.key);
    for (const model of found) {
      if (candidates.includes(model)) continue;
      const ok = await attempt(model);
      if (ok) return ok;
    }
  }

  // Nothing was broken, everything was just busy: wait briefly and retry the
  // best candidate. Kept short so the request stays within the function's
  // time limit and the caller isn't left hanging mid-conversation.
  if (sawBusy) {
    for (const delay of [700, 1600]) {
      await sleep(delay);
      for (const model of candidates.slice(0, 3)) {
        const ok = await attempt(model);
        if (ok) return ok;
      }
    }
    const busy = new Error(
      'Gemini is busy at the moment (high demand on the free tier). Wait a few seconds and say that again.'
    );
    busy.status = 503;
    throw busy;
  }

  throw last || new Error('No usable model for this provider.');
}

// ------------------------------------------------------------------ handler

async function handler(req, res) {
  if (req.method === 'GET') {
    const found = pickProvider(req);

    // ?diag=1 runs a real end-to-end probe and reports what the key can do.
    // It returns model names and error text only, never the key itself.
    if (/[?&]diag=1/.test(req.url || '')) {
      if (!found) return res.status(200).json({ configured: false });
      const out = { configured: true, provider: found.provider, tried: modelsFor(found.provider) };
      if (found.provider === 'google') {
        try {
          const r = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' +
              encodeURIComponent(found.key)
          );
          out.listStatus = r.status;
          const d = await r.json().catch(() => ({}));
          if (!r.ok) out.listError = d?.error?.message || 'list failed';
          out.available = (d.models || [])
            .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map((m) => String(m.name || '').replace(/^models\//, ''));
        } catch (e) {
          out.listError = String(e && e.message);
        }
      }
      try {
        const g = await generate({
          provider: found.provider,
          key: found.key,
          system: 'Reply with the single word OK.',
          messages: [{ role: 'user', content: 'hi' }],
          maxTokens: 20,
          json: false,
        });
        out.callOk = true;
        out.modelUsed = g.model;
        out.sample = g.text;
      } catch (e) {
        out.callOk = false;
        out.callError = String(e && e.message).slice(0, 400);
        out.callStatus = e && e.status;
      }
      return res.status(200).json(out);
    }

    return res.status(200).json({
      ok: true,
      configured: Boolean(found),
      provider: found ? found.provider : null,
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const found = pickProvider(req);
  if (!found) {
    return res.status(503).json({
      error:
        'No model key configured. Add GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY in your Vercel project settings and redeploy — or paste a key under Settings in the app.',
      code: 'no_key',
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const system = String(body?.system || '').slice(0, 20000);
  const messages = Array.isArray(body?.messages) ? body.messages.slice(-40) : [];
  const json = Boolean(body?.json);
  const maxTokens = Math.min(Number(body?.maxTokens) || 400, 2000);

  if (!system || messages.length === 0) {
    return res.status(400).json({ error: 'system and messages are required.' });
  }

  const clean = messages
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content).slice(0, 8000),
    }));

  if (!clean.length || clean[clean.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'The last message must come from the user.' });
  }

  try {
    const { text, model } = await generate({
      provider: found.provider,
      key: found.key,
      system,
      messages: clean,
      maxTokens,
      json,
    });
    return res.status(200).json({ text, provider: found.provider, model });
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    return res.status(status).json({
      error: err.message || 'The model provider could not be reached.',
      provider: found.provider,
    });
  }
}

module.exports = handler;
