// Wallet connection, swaps and StonkFun launches (Solana mainnet).
// Transactions are built with Raydium's SDK and trade API, signed in the user's wallet and sent through /api/rpc.
import { Connection, PublicKey, Keypair } from '@solana/web3.js'
import { Raydium } from '@raydium-io/raydium-sdk-v2'
import { getWallets } from '@wallet-standard/app'
import { buildPoolSwap, buildLaunch, SOL } from '../shared/build.js'

export const conn = new Connection(location.origin + '/api/rpc', { commitment: 'confirmed', disableRetryOnRateLimit: true })
const CHAIN = 'solana:mainnet'
let wallet = null, account = null, ray = null
const subs = new Set()
const emit = () => subs.forEach(f => f(address()))

export const address = () => account?.address || null
export const walletName = () => wallet?.name || null
export const onChange = f => { subs.add(f); return () => subs.delete(f) }

const usable = w => w.features['standard:connect'] && w.features['solana:signTransaction'] && w.chains.some(c => c.startsWith('solana:'))
export const listWallets = () => getWallets().get().filter(usable)
export const onWalletsRegistered = f => getWallets().on('register', f)

export async function connect(w, silent = false) {
  const { accounts } = await w.features['standard:connect'].connect(silent ? { silent: true } : undefined)
  if (!accounts?.length) throw new Error('No account in wallet')
  wallet = w; account = accounts[0]; ray = null
  try { localStorage.setItem('paired.wallet', w.name) } catch {}
  w.features['standard:events']?.on('change', ({ accounts: a }) => {
    if (!a) return
    account = a[0] || null; ray = null
    if (!account) wallet = null
    emit()
  })
  emit()
  return account.address
}

export async function autoConnect() {
  let name = null
  try { name = localStorage.getItem('paired.wallet') } catch {}
  if (!name) return null
  const w = listWallets().find(x => x.name === name)
  if (!w) return null
  try { return await connect(w, true) } catch { return null }
}

export async function disconnect() {
  try { await wallet?.features['standard:disconnect']?.disconnect() } catch {}
  wallet = null; account = null; ray = null
  try { localStorage.removeItem('paired.wallet') } catch {}
  emit()
}

const need = () => { if (!account) throw new Error('Connect a wallet first') }
const me = () => new PublicKey(account.address)

async function sdk() {
  need()
  if (!ray) ray = await Raydium.load({
    connection: conn, owner: me(), cluster: 'mainnet',
    disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: 'confirmed',
  })
  // createLaunchpad looks up Raydium's default curve params over HTTP; we pass them explicitly, so a failed lookup is fine
  const orig = ray.api.fetchLaunchConfigs.bind(ray.api)
  ray.api.fetchLaunchConfigs = async () => { try { return await orig() } catch { return [] } }
  return ray
}

async function confirm(sig, raw) {
  const start = Date.now()
  let lastSend = start
  while (Date.now() - start < 90_000) {
    await new Promise(r => setTimeout(r, 1500))
    const { value } = await conn.getSignatureStatuses([sig])
    const s = value[0]
    if (s?.err) throw new Error('Transaction failed on-chain: ' + JSON.stringify(s.err))
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return sig
    if (Date.now() - lastSend > 6000) { lastSend = Date.now(); conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {}) }
  }
  throw new Error('Not confirmed in time. Check your wallet history before trying again.')
}

// Sign every transaction in the wallet in one prompt, then send them in order
async function signSend(txs, extraSigners = [], onStatus) {
  need()
  for (const tx of txs) if (extraSigners.length) { try { tx.sign(extraSigners) } catch {} }
  onStatus?.('sign')
  const feat = wallet.features['solana:signTransaction']
  const outs = await feat.signTransaction(...txs.map(tx => ({ account, transaction: tx.serialize(), chain: CHAIN })))
  const sigs = []
  for (const o of outs) {
    const raw = o.signedTransaction
    const sig = await conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 })
    onStatus?.('sent', sig)
    await confirm(sig, raw)
    sigs.push(sig)
  }
  onStatus?.('confirmed', sigs[sigs.length - 1])
  return sigs
}

export async function solBalance() {
  if (!account) return 0
  return (await conn.getBalance(me())) / 1e9
}

export async function tokenBalance(mint) {
  need()
  const r = await conn.getParsedTokenAccountsByOwner(me(), { mint: new PublicKey(mint) })
  let raw = 0n, ui = 0, decimals = 6
  for (const a of r.value) {
    const t = a.account.data.parsed.info.tokenAmount
    raw += BigInt(t.amount); ui += Number(t.uiAmount || 0); decimals = t.decimals
  }
  return { raw: raw.toString(), ui, decimals }
}

const swapApi = async (path, body) => {
  const r = await fetch('/api/swap' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
  return r.json()
}

// Every buy and sell is a swap between SOL and the coin, routed by Raydium through the coin's quote asset.
export async function buy({ mint, tp }, sol, slippageBps = 500, onStatus) {
  need(); onStatus?.('build')
  const b = await buildPoolSwap(swapApi, { owner: address(), inputMint: SOL, outputMint: mint, amountRaw: String(Math.round(sol * 1e9)), slippageBps, tokenProgram: tp })
  const sigs = await signSend(b.transactions, [], onStatus)
  return { sig: sigs[sigs.length - 1] }
}

export async function sell({ mint, tp }, rawAmount, slippageBps = 800, onStatus) {
  need(); onStatus?.('build')
  const b = await buildPoolSwap(swapApi, { owner: address(), inputMint: mint, outputMint: SOL, amountRaw: String(rawAmount), slippageBps, tokenProgram: tp })
  const sigs = await signSend(b.transactions, [], onStatus)
  return { sig: sigs[sigs.length - 1] }
}

export const newMint = () => Keypair.generate()
export async function launch(args, onStatus) {
  const r = await sdk()
  onStatus?.('build')
  const b = await buildLaunch(r, conn, args)
  const sigs = await signSend(b.transactions, b.signers, onStatus)
  return { mint: b.mint, poolId: b.poolId, sig: sigs[0] }
}

