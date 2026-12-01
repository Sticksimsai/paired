// StonkFun coins, read from Raydium's LaunchLab index. StonkFun runs two platform configs on LaunchLab:
// standard launches and reward launches (the coin carries a transfer fee that pays holders).
import fs from 'node:fs'

export const PLATFORMS = {
  standard: process.env.SF_STANDARD || '4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7',
  reward: process.env.SF_REWARD || '6BwHHDg3u1854jC8PDLXvR4spTcLNaoBxLJNGC4nTESt',
}
export const PLATFORM_IDS = new Set(Object.values(PLATFORMS))
// Launches from this site are StonkFun reward coins: a 1% transfer fee that StonkFun pays out to holders.
// The fee cap matches StonkFun's own reward launches (no cap below the full supply).
export const LAUNCH = { platformId: PLATFORMS.reward, feeBps: 100, maxFee: '1000000000000000' }
// The site's own coin ($PAIRED, launched on StonkFun). It is always listed and leads the deck.
export const MAIN_MINT = process.env.MAIN_MINT || '2XLVNALW5XcGpQGxMxphCm1tdKbL6oNnkhj2cGXNMYkG'
export const SOL = 'So11111111111111111111111111111111111111112'
const MINT_HOST = 'https://launch-mint-v1.raydium.io'
const API_V3 = 'https://api-v3.raydium.io'
const FIX = process.env.FIXTURES || '' // folder of saved API answers, for running without internet

async function getJson(u, ms = 9000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms)
  try {
    const r = await fetch(u, { signal: ac.signal, headers: { accept: 'application/json' } })
    if (!r.ok) throw new Error(`${r.status} ${u.slice(0, 90)}`)
    return await r.json()
  } finally { clearTimeout(t) }
}

export const stonk = { quotes: new Map(), presets: new Map(), error: null, fetched: 0 }

const kindOf = pid => pid === PLATFORMS.reward ? 'reward' : 'standard'
const qSym = s => s === 'WSOL' ? 'SOL' : s

// One row of Raydium's list -> the fields the site keeps
export function fromRow(r) {
  const b = r.mintB || {}, dec = b.decimals ?? 9
  const target = Number(r.totalFundRaisingB || 0) / 10 ** dec
  const rate = r.migrateAmmId ? 100 : Math.min(100, Number(r.finishingRate || 0))
  return {
    mint: r.mint, poolId: r.poolId, name: r.name, symbol: r.symbol, description: r.description, image: r.imgUrl,
    twitter: r.twitter, telegram: r.telegram, website: r.website, creator: r.creator, createdAt: r.createAt,
    apiMc: Number(r.marketCap || 0), volumeUsd: Number(r.volumeU || 0), supply: Number(r.supply || 1e9), curve: rate,
    graduated: rate >= 100 || !!r.migrateAmmId, ammId: r.migrateAmmId || null,
    kind: kindOf(r.platformInfo?.pubKey), platformId: r.platformInfo?.pubKey, tokenProgram: r.mintProgramA,
    feeBps: Number(r.transferFeeBasePoints || 0),
    quote: { mint: b.address, symbol: qSym(b.symbol || '?'), decimals: dec, program: b.programId, logo: b.logoURI || '' },
    targetQ: target, raisedQ: target * rate / 100,
  }
}

function notePreset(r) {
  const b = r.mintB
  if (!b?.address || !PLATFORM_IDS.has(r.platformInfo?.pubKey)) return
  // the starting market cap tells the two StonkFun curve sizes apart; the small one is the default
  const p = { quote: b.address, symbol: qSym(b.symbol), decimals: b.decimals, program: b.programId, logo: b.logoURI || '', configId: r.configId,
    supply: '1000000000000000', totalSellA: String(r.totalSellA), totalFundRaisingB: String(r.totalFundRaisingB), at: r.createAt }
  const cur = stonk.presets.get(b.address)
  const small = r.totalSellA === '793100000000000'
  if (!small) return
  if (!cur || p.at > cur.at) stonk.presets.set(b.address, p)
}

async function page(pid, sort, size) {
  const u = `${MINT_HOST}/get/list?platformId=${pid}&sort=${sort}&size=${size}&mintType=default&includeNsfw=false`
  if (FIX) { try { return JSON.parse(fs.readFileSync(`${FIX}/${kindOf(pid)}-${sort}.json`, 'utf8')).data.rows } catch { return [] } }
  return (await getJson(u))?.data?.rows || []
}

// Coins worth a card: anything trading or graduated. Brand-new coins nobody has bought stay out of the deck.
export const worthShowing = c => c.graduated || c.curve >= 1 || c.apiMc >= 4000 || c.volumeUsd >= 500

export async function fetchCoins() {
  const out = new Map()
  const jobs = []
  for (const pid of PLATFORM_IDS) for (const [sort, size] of [['hotToken', 60], ['new', 40], ['lastTrade', 40]]) jobs.push(page(pid, sort, size).catch(e => { stonk.error = e.message; return [] }))
  const pages = await Promise.all(jobs)
  for (const rows of pages) for (const r of rows) {
    if (!r?.mint || !r.poolId || !PLATFORM_IDS.has(r.platformInfo?.pubKey)) continue
    notePreset(r)
    out.set(r.mint, fromRow(r))
  }
  if (out.size) { stonk.error = null; stonk.fetched = Date.now() }
  return out
}

export async function fetchByMints(mints) {
  if (!mints.length || FIX) return []
  try {
    const j = await getJson(`${MINT_HOST}/get/by/mints?ids=${mints.slice(0, 40).join(',')}`)
    return (j?.data?.rows || []).filter(r => r?.mint && PLATFORM_IDS.has(r.platformInfo?.pubKey)).map(fromRow)
  } catch { return [] }
}

// US dollar price of each quote asset (a stock token, STONK, SOL ...)
export async function refreshQuotes(mints) {
  const need = [...new Set([SOL, ...mints])]
  if (FIX) { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(`${FIX}/prices.json`, 'utf8')))) stonk.quotes.set(k, v) } catch {} ; return }
  for (let i = 0; i < need.length; i += 40) {
    try {
      const j = await getJson(`${API_V3}/mint/price?mints=${need.slice(i, i + 40).join(',')}`)
      for (const [k, v] of Object.entries(j?.data || {})) if (Number(v) > 0) stonk.quotes.set(k, Number(v))
    } catch (e) { console.warn('quote prices', e.message) }
  }
}
export const quoteUsd = mint => stonk.quotes.get(mint) || 0

// What a new coin can be paired with: every asset a recent StonkFun launch used, newest sizing for each.
export function launchPresets() {
  const order = ['SOL', 'STONK', 'SPYx', 'NVDAx', 'TSLAx', 'AMZNx', 'METAx', 'QQQx', 'GLDx']
  return [...stonk.presets.values()].map(p => ({ ...p, usd: quoteUsd(p.quote), raise: Number(p.totalFundRaisingB) / 10 ** p.decimals }))
    .sort((a, b) => (order.indexOf(a.symbol) + 99) % 99 - (order.indexOf(b.symbol) + 99) % 99 || a.symbol.localeCompare(b.symbol))
}

// Offline preview only (FIXTURES set): a made-up price path and trades so charts are not flat without internet.
export function sampleActivity(c) {
  let q = [...c.mint].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 2147483647, 7)
  const r = () => (q = q * 16807 % 2147483647) / 2147483647
  const now = Date.now(), end = c.priceSol || 1e-9, kline = []
  let v = end * (0.45 + r() * 0.5)
  for (let i = 0; i < 80; i++) { v = Math.max(end * 0.2, v * (1 + (r() - 0.47) * 0.09) + (end - v) * 0.03); kline.push({ t: now - (80 - i) * 60_000, c: i === 79 ? end : v }) }
  const trades = Array.from({ length: 22 }, (_, i) => ({ t: now - (22 - i) * 200_000, side: r() > 0.42 ? 'b' : 's', sol: +(0.05 + r() * 2.4).toFixed(3), tokens: 1, owner: 'sample' + i, sig: 'sample' + c.mint.slice(0, 6) + i }))
  return { kline, trades, activityAt: now, devPct: +(r() * 4).toFixed(1), top10Pct: +(12 + r() * 20).toFixed(1) }
}
