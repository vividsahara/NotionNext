/**
 * Public, read-only aggregate of one TokenTracker owner.
 *
 * This replaces the hosted InsForge edge function that used to live at
 * tt5ep6g2.ap-southeast.insforge.app (that service is winding down). It mints a
 * short-lived HS256 JWT for the single owner id, calls the self-hosted
 * instance's own summary / daily / model-breakdown functions, and returns
 * aggregates only — no device ids, no raw user id, no per-row detail.
 *
 * GET /api/token-stats            → last 30 days
 * GET /api/token-stats?days=365   → heatmap window (7..365)
 *
 * Env (set in the Vercel project, never in the repo):
 *   TT_BASE        – base URL of the self-hosted TokenTracker instance
 *   TT_USER_ID     – auth user id that owns the data on that instance
 *   TT_JWT_SECRET  – that instance's JWT_SECRET, used to mint a read JWT
 *   TT_ANON_KEY    – optional anon key, only sent when the gateway asks for it
 */
import crypto from 'node:crypto'

const TZ = 'Asia/Shanghai'
const CACHE_SECONDS = 600
const MODEL_WINDOW_DAYS = 30
const CACHE_MS = 5 * 60_000
const STALE_CACHE_MS = 60 * 60_000
const UPSTREAM_TIMEOUT_MS = 15_000

const cacheMap = new Map()
const flights = new Map()

const cacheKeyOf = (today, windowDays) => `${today}:${windowDays}`

function readConfig() {
  return {
    base: (process.env.TT_BASE || '').replace(/\/+$/, ''),
    userId: process.env.TT_USER_ID || '',
    jwtSecret: process.env.TT_JWT_SECRET || '',
    anonKey: process.env.TT_ANON_KEY || ''
  }
}

function missingConfig() {
  const { base, userId, jwtSecret } = readConfig()
  const missing = []
  if (!base) missing.push('TT_BASE')
  if (!userId) missing.push('TT_USER_ID')
  if (!jwtSecret) missing.push('TT_JWT_SECRET')
  return missing
}

function sendJson(res, data, status = 200, cacheControl) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader(
    'Cache-Control',
    cacheControl || (status >= 400 ? 'no-store' : `public, s-maxage=${CACHE_SECONDS}, stale-while-revalidate=120`)
  )
  res.status(status).json(data)
}

function ownerJwt({ userId, jwtSecret }) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const header = encode({ alg: 'HS256', typ: 'JWT' })
  const payload = encode({
    sub: userId,
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 300
  })
  const signature = crypto
    .createHmac('sha256', jwtSecret)
    .update(`${header}.${payload}`)
    .digest('base64url')
  return `${header}.${payload}.${signature}`
}

function dayInTz(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000))
  const get = (type) => parts.find((p) => p.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Upstream is a cross-border HTTP hop: retry once instead of failing hard. */
async function withRetry(fn, tries = 2) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      if (i + 1 < tries) await sleep(400 * (i + 1))
    }
  }
  throw last
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

function upstream(slug, params, jwt) {
  const { base, anonKey } = readConfig()
  const url = new URL(`${base}/functions/${slug}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const headers = { Authorization: `Bearer ${jwt}` }
  if (anonKey) headers.apikey = anonKey
  return fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) }).then(
    async (res) => {
      if (!res.ok) throw new Error(`${slug} ${res.status}`)
      return await res.json()
    }
  )
}

/**
 * Flatten model-breakdown's per-source/per-model rows into agent and model
 * rankings. Both maps only ever carry aggregates, never row-level detail.
 */
function foldBreakdown(breakdown, limit = 5) {
  const agents = new Map()
  const models = new Map()

  const add = (map, key, tokens, cost) => {
    const row = map.get(key) || { tokens: 0, cost: 0 }
    row.tokens += tokens
    row.cost += cost
    map.set(key, row)
  }

  for (const src of Array.isArray(breakdown?.sources) ? breakdown.sources : []) {
    const agent = src?.source || 'unknown'
    let agentTokens = 0
    let agentCost = 0
    for (const m of Array.isArray(src?.models) ? src.models : []) {
      const key = m?.model_id || m?.model || 'unknown'
      const tokens = Number(m?.totals?.total_tokens) || 0
      const cost = Number(m?.totals?.total_cost_usd) || 0
      agentTokens += tokens
      agentCost += cost
      add(models, key, tokens, cost)
    }
    add(agents, agent, agentTokens, agentCost)
  }

  const rank = (map) =>
    [...map.entries()]
      .filter(([, v]) => v.tokens > 0)
      .map(([name, v]) => ({
        name,
        tokens: v.tokens,
        cost_usd: Number(v.cost.toFixed(2))
      }))
      .sort((a, b) => b.tokens - a.tokens)

  const allAgents = rank(agents)
  const allModels = rank(models)
  return {
    agents: allAgents.slice(0, limit),
    models: allModels.slice(0, limit),
    agent_count: allAgents.length,
    model_count: allModels.length,
    tokens: allAgents.reduce((sum, a) => sum + a.tokens, 0),
    cost: allAgents.reduce((sum, a) => sum + a.cost_usd, 0)
  }
}

async function computePayload(today, windowDays, dailyFrom, modelFrom) {
  const jwt = ownerJwt(readConfig())
  // Calendar windows in the blog's timezone: week = Monday..today,
  // month = 1st..today, all = everything since the account started.
  const monthFrom = `${today.slice(0, 7)}-01`
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7
  const weekFrom = dayInTz(-dow)

  const jobs = [
    ['tokentracker-account-summary', { from: '2020-01-01', to: today, tz: TZ }],
    ['tokentracker-account-daily', { from: dailyFrom, to: today, tz: TZ }],
    ['tokentracker-account-model-breakdown', { from: modelFrom, to: today, tz: TZ }],
    ['tokentracker-account-model-breakdown', { from: today, to: today, tz: TZ }],
    ['tokentracker-account-model-breakdown', { from: '2023-11-01', to: today, tz: TZ }],
    ['tokentracker-account-model-breakdown', { from: weekFrom, to: today, tz: TZ }],
    ['tokentracker-account-model-breakdown', { from: monthFrom, to: today, tz: TZ }]
  ]
  const results = await mapLimit(jobs, 3, ([slug, params]) =>
    withRetry(() => upstream(slug, params, jwt))
  )
  const [summary, daily, breakdown, todayBreakdown, allBreakdown, weekBreakdown, monthBreakdown] =
    results

  const totals = summary?.totals ?? {}
  const days = Array.isArray(daily?.data) ? daily.data : []

  // Last-30d model ranking kept for the compact widget.
  const models = foldBreakdown(breakdown, 8).models
  const todayStats = foldBreakdown(todayBreakdown, 12)
  const allStats = foldBreakdown(allBreakdown, 8)
  const todayRow = days.find((d) => d?.day === today)

  const weekStats = weekFrom === today ? todayStats : foldBreakdown(weekBreakdown, 8)
  const monthStats = foldBreakdown(monthBreakdown, 8)

  const sumSince = (from) =>
    days.reduce(
      (acc, d) => {
        if (!d?.day || d.day < from) return acc
        acc.tokens += Number(d.total_tokens) || 0
        acc.cost += Number(d.total_cost_usd) || 0
        acc.conversations += Number(d.conversation_count) || 0
        return acc
      },
      { tokens: 0, cost: 0, conversations: 0 }
    )

  const weekSum = sumSince(weekFrom)
  const monthSum = sumSince(monthFrom)

  return {
    source: readConfig().base,
    generated_at: new Date().toISOString(),
    range: { from: summary?.from ?? null, to: summary?.to ?? today },
    totals: {
      tokens: Number(totals.total_tokens) || 0,
      cost_usd: Number(totals.total_cost_usd) || 0,
      conversations: Number(totals.conversation_count) || 0,
      active_days: Number(summary?.days) || 0,
      input_tokens: Number(totals.input_tokens) || 0,
      output_tokens: Number(totals.output_tokens) || 0,
      cached_input_tokens: Number(totals.cached_input_tokens) || 0
    },
    rolling: {
      last_7d_tokens: Number(summary?.rolling?.last_7d?.totals?.billable_total_tokens) || 0,
      last_30d_tokens: Number(summary?.rolling?.last_30d?.totals?.billable_total_tokens) || 0,
      avg_per_active_day: Number(summary?.rolling?.last_30d?.avg_per_active_day) || 0
    },
    today: {
      date: today,
      tokens: Number(todayRow?.total_tokens) || Number(todayStats.tokens) || 0,
      cost_usd: Number(todayRow?.total_cost_usd) || Number(todayStats.cost) || 0,
      conversations: Number(todayRow?.conversation_count) || 0,
      agents: todayStats.agents,
      models: todayStats.models,
      agent_count: todayStats.agent_count,
      model_count: todayStats.model_count
    },
    all_time: {
      agents: allStats.agents,
      models: allStats.models
    },
    windows: {
      today: {
        label: '今日',
        from: today,
        to: today,
        tokens: Number(todayRow?.total_tokens) || todayStats.tokens,
        cost_usd: Number(todayRow?.total_cost_usd) || todayStats.cost,
        conversations: Number(todayRow?.conversation_count) || 0,
        agents: todayStats.agents,
        agent_count: todayStats.agent_count,
        model_count: todayStats.model_count
      },
      week: {
        label: '本周',
        from: weekFrom,
        to: today,
        tokens: weekSum.tokens,
        cost_usd: weekSum.cost,
        conversations: weekSum.conversations,
        agents: weekStats.agents,
        agent_count: weekStats.agent_count,
        model_count: weekStats.model_count
      },
      month: {
        label: '本月',
        from: monthFrom,
        to: today,
        tokens: monthSum.tokens,
        cost_usd: monthSum.cost,
        conversations: monthSum.conversations,
        agents: monthStats.agents,
        agent_count: monthStats.agent_count,
        model_count: monthStats.model_count
      },
      all: {
        label: '总计',
        from: summary?.from ?? null,
        to: today,
        tokens: Number(totals.total_tokens) || 0,
        cost_usd: Number(totals.total_cost_usd) || 0,
        conversations: Number(totals.conversation_count) || 0,
        agents: allStats.agents,
        agent_count: allStats.agent_count,
        model_count: allStats.model_count
      }
    },
    daily: days.map((d) => ({
      day: d?.day,
      tokens: Number(d?.total_tokens) || 0,
      cost_usd: Number(d?.total_cost_usd) || 0,
      conversations: Number(d?.conversation_count) || 0
    })),
    models,
    window_days: windowDays,
    model_window_days: MODEL_WINDOW_DAYS
  }
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    return res.status(204).end()
  }
  if (req.method !== 'GET') return sendJson(res, { error: 'method_not_allowed' }, 405)

  const missing = missingConfig()
  if (missing.length) {
    return sendJson(
      res,
      { error: 'stats_not_configured', missing, detail: 'Set these env vars in the Vercel project' },
      503
    )
  }

  const today = dayInTz(0)
  const requested = Number(req.query?.days)
  const windowDays = Number.isFinite(requested) && requested > 0
    ? Math.min(365, Math.max(7, Math.round(requested)))
    : 30
  const modelFrom = dayInTz(-(MODEL_WINDOW_DAYS - 1))
  // daily always covers at least ~5 weeks so the week/month windows are complete
  const dailyFrom = dayInTz(-Math.max(windowDays - 1, 34))

  const cacheKey = cacheKeyOf(today, windowDays)
  for (const [key, entry] of cacheMap) {
    if (Date.now() - entry.at >= STALE_CACHE_MS) cacheMap.delete(key)
  }
  const hit = cacheMap.get(cacheKey)
  if (hit && Date.now() - hit.at < CACHE_MS) return sendJson(res, hit.payload)

  try {
    let flight = flights.get(cacheKey)
    if (!flight) {
      flight = computePayload(today, windowDays, dailyFrom, modelFrom).finally(() =>
        flights.delete(cacheKey)
      )
      flights.set(cacheKey, flight)
    }
    const payload = await flight
    cacheMap.set(cacheKey, { at: Date.now(), payload })
    return sendJson(res, payload)
  } catch (e) {
    const lastGood = cacheMap.get(cacheKey)
    if (lastGood && Date.now() - lastGood.at < STALE_CACHE_MS) {
      return sendJson(
        res,
        {
          ...lastGood.payload,
          freshness: { stale: true, generated_at: lastGood.payload.generated_at }
        },
        200,
        'no-store'
      )
    }
    return sendJson(res, { error: 'stats_unavailable', detail: String(e?.message || e) }, 502)
  }
}

export const config = { maxDuration: 60 }