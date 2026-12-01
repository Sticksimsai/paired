// Solana and Raydium reads: SOL price, trades, price history and holders.
import { Connection, PublicKey } from '@solana/web3.js'
import { LaunchpadPool, LAUNCHPAD_PROGRAM } from '@raydium-io/raydium-sdk-v2'

export const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com'
export const connection = new Connection(RPC_URL, 'confirmed')
export const PROGRAM = LAUNCHPAD_PROGRAM
export const SOL_MINT = new PublicKey('So11111111111111111111111111111111111111112')

const MINT_HOST = 'https://launch-mint-v1.raydium.io'
const HIST_HOST = 'https://launch-history-v1.raydium.io'
const API_V3 = 'https://api-v3.raydium.io'

async function getJson(u, ms = 8000) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), ms)
  try {
    const r = await fetch(u, { signal: ac.signal, headers: { accept: 'application/json' } })
    if (!r.ok) throw new Error(`${r.status} ${u}`)
    return await r.json()
  } finally { clearTimeout(t) }
}

// ---------- prices
let solUsd = { v: 0, t: 0 }
export async function getSolUsd() {
  if (Date.now() - solUsd.t < 60_000 && solUsd.v) return solUsd.v
  try {
    const j = await getJson(`${API_V3}/mint/price?mints=${SOL_MINT.toBase58()}`)
    const v = Number(j?.data?.[SOL_MINT.toBase58()])
    if (v > 0) solUsd = { v, t: Date.now() }
  } catch (e) { console.warn('sol price', e.message) }
  return solUsd.v || 150
}

// ---------- Raydium launch APIs (indexed by Raydium); every caller falls back to RPC
export async function apiTrades(poolId) {
  try {
    const j = await getJson(`${HIST_HOST}/trade?poolId=${poolId}&limit=60`)
    return (j?.data?.rows || []).map(r => ({ t: r.blockTime * 1000, side: r.side === 'buy' ? 'b' : 's', sol: Number(r.amountB), tokens: Number(r.amountA), owner: r.owner, sig: r.txid }))
  } catch { return null }
}
export async function apiKline(poolId) {
  try {
    const j = await getJson(`${HIST_HOST}/kline?poolId=${poolId}&interval=1m&limit=80`)
    return (j?.data?.rows || []).map(r => ({ t: r.t * (r.t < 1e12 ? 1000 : 1), c: Number(r.c) }))
  } catch { return null }
}

// RPC fallback: parse the most recent pool transactions into buys and sells
export async function rpcTrades(poolId, mint, limit = 25) {
  const sigs = await connection.getSignaturesForAddress(new PublicKey(poolId), { limit })
  const ok = sigs.filter(s => !s.err)
  const txs = await connection.getParsedTransactions(ok.map(s => s.signature), { maxSupportedTransactionVersion: 0 })
  const out = []
  txs.forEach((tx, i) => {
    if (!tx?.meta) return
    const keys = tx.transaction.message.accountKeys
    const owner = keys[0].pubkey.toBase58()
    const pre = tx.meta.preTokenBalances?.find(b => b.mint === mint && b.owner === owner)
    const post = tx.meta.postTokenBalances?.find(b => b.mint === mint && b.owner === owner)
    const dTok = Number(post?.uiTokenAmount.uiAmount || 0) - Number(pre?.uiTokenAmount.uiAmount || 0)
    if (!dTok) return
    const dSol = (tx.meta.postBalances[0] - tx.meta.preBalances[0] + tx.meta.fee) / 1e9
    out.push({ t: (tx.blockTime || ok[i].blockTime || 0) * 1000, side: dTok > 0 ? 'b' : 's', sol: Math.abs(dSol), tokens: Math.abs(dTok), owner, sig: ok[i].signature })
  })
  return out.sort((a, b) => a.t - b.t)
}

// Largest holders, with token accounts resolved to owner wallets
export async function topHolders(mint, supply, excludeAccounts = []) {
  const r = await connection.getTokenLargestAccounts(new PublicKey(mint))
  const rows = r.value.filter(a => !excludeAccounts.includes(a.address.toBase58())).slice(0, 15)
  const infos = await connection.getMultipleParsedAccounts(rows.map(a => a.address))
  return rows.map((a, i) => ({
    owner: infos.value[i]?.data?.parsed?.info?.owner || a.address.toBase58(),
    pct: +(Number(a.uiAmount || 0) / supply * 100).toFixed(2),
  })).filter(h => h.pct > 0)
}

const META_PROGRAM = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s')
// name, ticker, picture and links from the token's own metadata
export async function tokenMeta(mint) {
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('metadata'), META_PROGRAM.toBuffer(), new PublicKey(mint).toBuffer()], META_PROGRAM)
  const acc = await connection.getAccountInfo(pda)
  if (!acc) return null
  const d = acc.data; let o = 65
  const rd = () => { const n = d.readUInt32LE(o); o += 4; const v = d.subarray(o, o + n).toString('utf8').replace(/\0+$/, '').trim(); o += n; return v }
  const name = rd(), symbol = rd(), uri = rd()
  let j = null
  if (/^https?:\/\//.test(uri)) { try { j = await getJson(uri, 6000) } catch {} }
  const pick = (...v) => v.find(x => typeof x === 'string' && x) || ''
  return {
    name: name || j?.name || '', symbol: symbol || j?.symbol || '', uri, description: pick(j?.description),
    image: pick(j?.image), twitter: pick(j?.twitter, j?.extensions?.twitter), telegram: pick(j?.telegram, j?.extensions?.telegram),
    website: pick(j?.website, j?.extensions?.website, j?.external_url), createdAt: Number(j?.createdOn && Date.parse(j.createdOn)) || 0,
  }
}

// A LaunchLab pool as it is on-chain, used to check a launch reported by the site
export async function readPools(poolIds) {
  const out = {}
  const keys = poolIds.slice(0, 100).map(k => new PublicKey(k))
  const accs = await connection.getMultipleAccountsInfo(keys)
  accs.forEach((a, j) => {
    if (!a) return
    const p = LaunchpadPool.decode(a.data)
    out[keys[j].toBase58()] = { status: p.status, mintA: p.mintA.toBase58(), creator: p.creator.toBase58(), platformId: p.platformId.toBase58() }
  })
  return out
}
