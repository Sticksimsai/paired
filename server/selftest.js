// Builds the same transactions the site builds and simulates them on mainnet. Nothing is signed or sent.
import { PublicKey } from '@solana/web3.js'
import { Raydium } from '@raydium-io/raydium-sdk-v2'
import { connection } from './chain.js'
import { LAUNCH, launchPresets } from './stonk.js'
import { buildPoolSwap, buildLaunch, SOL } from '../shared/build.js'

const SWAP_HOST = 'https://transaction-v1.raydium.io'
export async function swapApi(path, body) {
  const r = await fetch(SWAP_HOST + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
  return r.json()
}

const sdkFor = owner => Raydium.load({
  connection, owner: new PublicKey(owner), cluster: 'mainnet', disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: 'confirmed',
}).then(r => { const o = r.api.fetchLaunchConfigs.bind(r.api); r.api.fetchLaunchConfigs = async () => { try { return await o() } catch { return [] } }; return r })

async function sim(txs) {
  const out = []
  for (const tx of txs) {
    const { value } = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' })
    out.push({ ok: !value.err, err: value.err || undefined, units: value.unitsConsumed, logs: value.err ? (value.logs || []).slice(-8) : undefined })
  }
  return { ok: out.every(o => o.ok), txs: out }
}

// A wallet with SOL to stand in as the payer: simulation needs a funded fee payer, it never needs its signature.
async function funded(candidates) {
  for (const c of candidates) { try { if ((await connection.getBalance(new PublicKey(c))) > 2e8) return c } catch {} }
  return null
}
async function holderOf(mint, skip) {
  const big = await connection.getTokenLargestAccounts(new PublicKey(mint))
  for (const a of big.value.slice(0, 12)) {
    const info = await connection.getParsedAccountInfo(a.address)
    const owner = info.value?.data?.parsed?.info?.owner
    if (!owner || skip.includes(owner)) continue
    const acc = await connection.getAccountInfo(new PublicKey(owner))
    if (acc && acc.owner.toBase58() === '11111111111111111111111111111111' && acc.lamports > 5e6) return { owner, raw: a.amount }
  }
  return null
}

// `coins` is the server's live list; ?mint= picks one, ?stage=curve|pool picks by stage
export async function selftest(what, q = {}, coins = []) {
  const res = { what, at: new Date().toISOString() }
  const rich = await funded([q.payer, '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'].filter(Boolean))
  if (what === 'buy' || what === 'sell') {
    const c = q.mint ? coins.find(x => x.mint === q.mint) : coins.find(x => (q.stage === 'pool' ? x.graduated : !x.graduated && x.curve > 2) && (!q.quote || x.quote.symbol === q.quote))
    if (!c) throw new Error('no listed coin matches')
    res.coin = { mint: c.mint, symbol: c.symbol, quote: c.quote.symbol, stage: c.graduated ? 'pool' : 'curve', kind: c.kind }
    if (what === 'buy') {
      if (!rich) throw new Error('no funded payer')
      const b = await buildPoolSwap(swapApi, { owner: rich, inputMint: SOL, outputMint: c.mint, amountRaw: '50000000', slippageBps: 500, tokenProgram: c.tokenProgram })
      return { ...res, payer: rich, hops: b.quote?.routePlan?.length, out: b.quote?.outputAmount, ...(await sim(b.transactions)) }
    }
    const h = await holderOf(c.mint, [c.poolId, c.ammId].filter(Boolean))
    if (!h) throw new Error('no holder wallet found to simulate a sell')
    const b = await buildPoolSwap(swapApi, { owner: h.owner, inputMint: c.mint, outputMint: SOL, amountRaw: (BigInt(h.raw) / 10n).toString(), slippageBps: 800, tokenProgram: c.tokenProgram })
    return { ...res, payer: h.owner, hops: b.quote?.routePlan?.length, out: b.quote?.outputAmount, ...(await sim(b.transactions)) }
  }
  if (what === 'launch') {
    if (!rich) throw new Error('no funded payer')
    const presets = launchPresets()
    const preset = presets.find(p => p.symbol === (q.quote || 'SOL'))
    if (!preset) throw new Error('no curve preset for that pair yet; have: ' + presets.map(p => p.symbol).join(', '))
    const r = await sdkFor(rich)
    const b = await buildLaunch(r, connection, { platformId: LAUNCH.platformId, fee: LAUNCH, preset, name: 'Self Test', symbol: 'TEST', uri: 'https://example.com/selftest.json', buySol: Number(q.buy || 0) })
    return { ...res, payer: rich, pair: preset.symbol, mint: b.mint, ...(await sim(b.transactions)) }
  }
  throw new Error('unknown test')
}
