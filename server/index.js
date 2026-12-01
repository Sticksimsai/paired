// Paired server: serves the app, hosts token metadata, keeps a live view of StonkFun coins
// (read from Raydium LaunchLab), and proxies RPC so the key stays private.
import express from 'express'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { selftest, swapApi } from './selftest.js'
import fs from 'node:fs'
import { stonk, PLATFORMS, PLATFORM_IDS, fetchCoins, fetchByMints, refreshQuotes, quoteUsd, worthShowing, launchPresets, sampleActivity, LAUNCH, MAIN_MINT } from './stonk.js'
import { xLink } from '../shared/links.js'
import { initDb, saveMeta, getMeta, saveCoin, listCoins, bumpSwipe, listSwipes } from './db.js'
import { RPC_URL, getSolUsd, readPools, apiTrades, apiKline, rpcTrades, topHolders } from './chain.js'

const PORT = process.env.PORT || 3000
const BASE = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '3mb' }))

// ---------- tiny rate limiter
const hits = new Map()
const limit = (key, max, ms) => {
  const now = Date.now(), h = (hits.get(key) || []).filter(t => now - t < ms)
  h.push(now); hits.set(key, h)
  return h.length > max
}
const ip = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()

// ---------- live state
const state = { coins: new Map(), updated: 0, solUsd: 150, swipes: {} }
const voted = new Map() // ip|mint|dir -> day, so one browser cannot stack a tally
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

async function refreshList() {
  const [fresh, local] = await Promise.all([fetchCoins(), listCoins()])
  // coins launched from this site stay listed even when they drop off StonkFun's hot and new pages
  const mine = new Set([MAIN_MINT, ...local.map(l => l.mint)])
  const missing = [...mine].filter(m => !fresh.has(m))
  for (const c of await fetchByMints(missing)) fresh.set(c.mint, c)
  await refreshQuotes([...fresh.values()].map(c => c.quote.mint))
  state.solUsd = quoteUsd('So11111111111111111111111111111111111111112') || await getSolUsd()
  for (const c of fresh.values()) {
    if (!mine.has(c.mint) && !worthShowing(c)) continue
    const old = state.coins.get(c.mint) || {}
    const mcUsd = c.apiMc, priceUsd = c.supply ? mcUsd / c.supply : 0
    state.coins.set(c.mint, { ...old, ...c, mcUsd, priceUsd, priceSol: priceUsd / state.solUsd, here: mine.has(c.mint), main: c.mint === MAIN_MINT, seen: Date.now() })
  }
  // forget coins that have been off every page for an hour
  for (const [k, c] of state.coins) if (Date.now() - (c.seen || 0) > 3600_000) state.coins.delete(k)
  if (fresh.size) state.updated = Date.now()
}

// Trades and candles come back priced in the coin's quote asset; the site shows SOL, so convert at today's price.
async function refreshActivity(c) {
  if (process.env.FIXTURES) { Object.assign(c, sampleActivity(c)); return } // offline preview only
  const k2sol = (quoteUsd(c.quote.mint) || 0) / state.solUsd || (c.quote.symbol === 'SOL' ? 1 : 0)
  let trades = await apiTrades(c.poolId)
  if ((!trades || !trades.length) && c.quote.symbol === 'SOL' && !c.graduated) trades = await rpcTrades(c.poolId, c.mint).catch(() => [])
  trades = [...(trades || [])].sort((x, y) => x.t - y.t).map(t => ({ ...t, sol: t.sol * k2sol }))
  c.trades = trades.slice(-60)
  let k = await apiKline(c.poolId)
  if (!k || k.length < 2) k = trades.filter(t => t.tokens > 0).map(t => ({ t: t.t, c: t.sol / t.tokens }))
  else k = k.map(x => ({ t: x.t, c: x.c * k2sol }))
  c.kline = [...k].sort((x, y) => x.t - y.t).slice(-80)
  c.activityAt = Date.now()
}

async function refreshHolders(c) {
  if (!c.supply) return
  const top = await topHolders(c.mint, c.supply, [])
  c.holders = top.map(h => ({ ...h, dev: h.owner === c.creator }))
  c.devPct = c.holders.find(h => h.dev)?.pct || 0
  c.top10Pct = +c.holders.slice(0, 10).reduce((a, h) => a + h.pct, 0).toFixed(1)
  c.holdersAt = Date.now()
}

let busy = false
async function loop() {
  if (busy) return
  busy = true
  try {
    await refreshList()
    // activity for the 24 biggest coins, oldest refresh first, a few per pass
    const top = [...state.coins.values()].sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0) || 0).sort((a, b) => (b.volumeUsd || 0) - (a.volumeUsd || 0) || (b.mcUsd || 0) - (a.mcUsd || 0)).slice(0, 24)
    const mainCoin = state.coins.get(MAIN_MINT); if (mainCoin && !top.includes(mainCoin)) top.push(mainCoin)
    const due = top.sort((a, b) => (a.activityAt || 0) - (b.activityAt || 0)).slice(0, 4)
    for (const c of due) await refreshActivity(c).catch(e => console.warn('activity', c.mint, e.message))
    if (process.env.RPC_URL) {
      const dueH = top.filter(c => Date.now() - (c.holdersAt || 0) > 120_000).slice(0, 2)
      for (const c of dueH) await refreshHolders(c).catch(e => console.warn('holders', c.mint, e.message))
    }
  } catch (e) { console.warn('loop', e.message) }
  busy = false
}

const pub = c => ({
  mint: c.mint, poolId: c.poolId, name: c.name, symbol: c.symbol, description: c.description, image: c.image,
  twitter: c.twitter, telegram: c.telegram, website: c.website, creator: c.creator, createdAt: c.createdAt,
  priceSol: c.priceSol, mcUsd: c.mcUsd || 0, curve: c.curve || 0, raisedSol: c.raisedQ, targetSol: c.targetQ,
  graduated: !!c.graduated, supply: c.supply, trades: c.trades || [], kline: c.kline || [],
  holders: c.holders || [], devPct: c.devPct ?? null, top10Pct: c.top10Pct ?? null, volumeUsd: c.volumeUsd || 0,
  q: c.quote.symbol, qMint: c.quote.mint, qLogo: c.quote.logo, qUsd: quoteUsd(c.quote.mint) || 0, kind: c.kind, feeBps: c.feeBps, tp: c.tokenProgram, here: !!c.here, main: !!c.main,
  likes: state.swipes[c.mint]?.likes || 0, passes: state.swipes[c.mint]?.passes || 0, saves: state.swipes[c.mint]?.saves || 0,
})

// ---------- API
app.get('/api/config', async (req, res) => {
  res.json({ platforms: PLATFORMS, mainMint: MAIN_MINT, network: 'mainnet', solUsd: state.solUsd, base: BASE })
})

// Raydium trade API passthrough, used for coins that have graduated to a pool
app.get('/api/swap/compute/swap-base-in', async (req, res) => {
  if (limit('swap:' + ip(req), 60, 60_000)) return res.status(429).json({ error: 'rate limited' })
  try { res.json(await swapApi('/compute/swap-base-in?' + new URLSearchParams(req.query))) } catch (e) { res.status(502).json({ success: false, msg: e.message }) }
})
app.post('/api/swap/transaction/swap-base-in', async (req, res) => {
  if (limit('swap:' + ip(req), 60, 60_000)) return res.status(429).json({ error: 'rate limited' })
  try { res.json(await swapApi('/transaction/swap-base-in', req.body)) } catch (e) { res.status(502).json({ success: false, msg: e.message }) }
})

// Simulates the site's real transactions on mainnet. Read-only: nothing is signed or sent.
app.get('/api/selftest/:what', async (req, res) => {
  if (limit('selftest', 12, 60_000)) return res.status(429).json({ error: 'rate limited' })
  try { res.json(await selftest(req.params.what, req.query, [...state.coins.values()])) } catch (e) { res.status(500).json({ ok: false, error: String(e.message).slice(0, 400), stack: String(e.stack || '').split('\n').slice(0, 4) }) }
})

// The pairs a new coin can launch against, sized like the newest StonkFun launch on each
app.get('/api/launch-config', (req, res) => res.json({ ...LAUNCH, presets: launchPresets() }))
app.get('/api/status', (req, res) => res.json({ coins: state.coins.size, updated: state.updated, error: stonk.error, quotes: stonk.quotes.size, presets: launchPresets().map(p => p.symbol) }))

app.get('/api/coins', (req, res) => {
  res.json({ updated: state.updated, solUsd: state.solUsd, coins: [...state.coins.values()].filter(c => c.priceSol).map(pub) })
})

// One tally per visitor, coin and direction per day. Likes are sent by the site after a buy confirms.
app.post('/api/swipe', async (req, res) => {
  const { mint, dir } = req.body || {}
  if (!B58.test(mint || '') || !['r', 'l', 'u'].includes(dir) || !state.coins.has(mint)) return res.status(400).json({ error: 'bad request' })
  if (limit('swipe:' + ip(req), 40, 60_000)) return res.status(429).json({ error: 'rate limited' })
  const day = new Date().toISOString().slice(0, 10), key = `${ip(req)}|${mint}|${dir}`
  if (voted.get(key) === day) return res.json({ ok: true, counted: false })
  if (voted.size > 50_000) voted.clear()
  voted.set(key, day)
  try {
    await bumpSwipe(mint, dir)
    const r = (state.swipes[mint] ||= { likes: 0, passes: 0, saves: 0 })
    r[{ r: 'likes', l: 'passes', u: 'saves' }[dir]]++
    res.json({ ok: true, counted: true, ...r })
  } catch (e) { res.status(500).json({ error: 'could not save' }) }
})

app.get('/api/coin/:mint', async (req, res) => {
  const c = state.coins.get(req.params.mint)
  if (!c) return res.status(404).json({ error: 'not found' })
  if (Date.now() - (c.activityAt || 0) > 10_000) await refreshActivity(c).catch(() => {})
  if (Date.now() - (c.holdersAt || 0) > 60_000) await refreshHolders(c).catch(() => {})
  res.json(pub(c))
})

// Token metadata: the app uploads name, ticker, links and image before the launch transaction
app.post('/api/metadata', async (req, res) => {
  if (limit('meta:' + ip(req), 10, 3600_000)) return res.status(429).json({ error: 'Too many uploads, try again later' })
  const b = req.body || {}
  const name = String(b.name || '').trim().slice(0, 32), symbol = String(b.symbol || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10)
  if (!name || !symbol) return res.status(400).json({ error: 'Name and ticker are required' })
  let image = null, mime = null
  if (b.image) {
    const m = /^data:(image\/(png|jpeg|gif|webp));base64,(.+)$/.exec(b.image)
    if (!m) return res.status(400).json({ error: 'Image must be PNG, JPG, GIF or WEBP' })
    image = Buffer.from(m[3], 'base64'); mime = m[1]
    if (image.length > 2_000_000) return res.status(400).json({ error: 'Image must be under 2 MB' })
  }
  const clean = (v, n = 200) => String(v || '').trim().slice(0, n)
  const tw = xLink(b.twitter)
  if (tw === null) return res.status(400).json({ error: 'The X link has to be an x.com or twitter.com link' })
  const id = crypto.randomBytes(9).toString('base64url')
  await saveMeta({
    id, name, symbol, description: clean(b.description, 500), twitter: tw, telegram: '',
    website: B58.test(b.mint || '') ? `${BASE}/coin/${b.mint}` : BASE, image, mime, creator: B58.test(b.creator || '') ? b.creator : null,
  })
  res.json({ id, uri: `${BASE}/m/${id}.json` })
})

app.get('/m/:id.json', async (req, res) => {
  const m = await getMeta(req.params.id)
  if (!m) return res.status(404).end()
  res.set('cache-control', 'public, max-age=31536000, immutable').json({
    name: m.name, symbol: m.symbol, description: m.description || '',
    image: m.image ? `${BASE}/m/${m.id}.img` : '',
    extensions: { twitter: m.twitter || undefined, telegram: m.telegram || undefined, website: m.website || undefined },
    createdOn: BASE,
  })
})

app.get('/m/:id.img', async (req, res) => {
  const m = await getMeta(req.params.id)
  if (!m?.image) return res.status(404).end()
  res.set('content-type', m.mime).set('cache-control', 'public, max-age=31536000, immutable').send(m.image)
})

// The app reports a confirmed launch; we only record it once the pool is on-chain under our platform
app.post('/api/launched', async (req, res) => {
  const { metaId, mint, poolId, signature, creator } = req.body || {}
  if (![mint, poolId, creator].every(v => B58.test(v || ''))) return res.status(400).json({ error: 'bad input' })
  let p = null
  for (let i = 0; i < 6 && !p; i++) {
    p = (await readPools([poolId]).catch(() => ({})))[poolId]
    if (p && (p.mintA !== mint || !PLATFORM_IDS.has(p.platformId))) return res.status(400).json({ error: 'That pool is not a StonkFun launch of this coin' })
    if (!p) await new Promise(r => setTimeout(r, 2000))
  }
  if (!p) return res.status(400).json({ error: 'Pool not found on StonkFun yet' })
  const m = metaId ? await getMeta(metaId) : null
  await saveCoin({ mint, poolId, metaId, creator: p.creator, name: m?.name, symbol: m?.symbol, signature })
  refreshList().catch(() => {})
  res.json({ ok: true })
})

// RPC proxy: only the read and send methods the app needs
const RPC_ALLOW = new Set(['getLatestBlockhash', 'sendTransaction', 'getAccountInfo', 'getMultipleAccounts', 'getSignatureStatuses',
  'getBalance', 'getTokenAccountsByOwner', 'getParsedTokenAccountsByOwner', 'getEpochInfo', 'getSlot', 'simulateTransaction',
  'getMinimumBalanceForRentExemption', 'getFeeForMessage', 'getTokenAccountBalance', 'getRecentPrioritizationFees',
  'getBlockHeight', 'isBlockhashValid', 'getGenesisHash', 'getVersion', 'getBlockTime'])
app.post('/api/rpc', async (req, res) => {
  if (limit('rpc:' + ip(req), 600, 60_000)) return res.status(429).json({ error: 'rate limited' })
  const body = req.body
  const calls = Array.isArray(body) ? body : [body]
  if (!calls.length || calls.length > 50 || calls.some(c => !RPC_ALLOW.has(c?.method))) return res.status(400).json({ error: 'method not allowed' })
  try {
    const r = await fetch(RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    res.status(r.status).type('application/json').send(await r.text())
  } catch (e) { res.status(502).json({ error: e.message }) }
})

app.get('/healthz', (req, res) => res.json({ ok: true, coins: state.coins.size, updated: state.updated }))

// ---------- app
app.use(express.static(path.join(root, 'dist'), { index: 'index.html', maxAge: '1h' }))
// A coin's page gets its own title and link preview, including coins that have not launched yet
let indexHtml = null
const esc = v => String(v || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
app.get(/^\/coin\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/, (req, res, next) => {
  const mint = req.params[0], live = state.coins.get(mint), c = live
  if (!c) return next()
  try { indexHtml ||= fs.readFileSync(path.join(root, 'dist', 'index.html'), 'utf8') } catch { return next() }
  const title = `${c.name} ($${c.symbol}) on Paired`
  const img = (c.image || '/pfp.png').startsWith('http') ? c.image : BASE + (c.image || '/pfp.png')
  const tags = `<title>${esc(title)}</title><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(c.description || 'Swipe right on your next stonk.')}"><meta property="og:image" content="${esc(img)}"><meta property="og:url" content="${BASE}/coin/${mint}"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:image" content="${esc(img)}">`
  res.type('html').send(indexHtml.replace(/<title>[^<]*<\/title>/, '').replace(/<meta property="og:(title|description|image|url)"[^>]*>/g, '').replace(/<meta name="twitter:(card|title|image)"[^>]*>/g, '').replace('</head>', tags + '</head>'))
})
app.get(/^\/(?!api|m\/).*/, (req, res) => res.sendFile(path.join(root, 'dist', 'index.html')))

await initDb()
try { state.swipes = await listSwipes() } catch (e) { console.warn('swipes', e.message) }
app.listen(PORT, () => {
  console.log(`paired on ${BASE}`)
  if (!process.env.RPC_URL) console.warn('RPC_URL not set: using the public mainnet RPC, which is slow and rate limited')
})
loop(); setInterval(loop, 15_000)
