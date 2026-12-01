// Transaction builders shared by the site (signed in the wallet) and the server self-test (simulated only).
import { PublicKey, Keypair, VersionedTransaction } from '@solana/web3.js'
import { TxVersion, LAUNCHPAD_PROGRAM, LaunchpadConfig, PlatformConfig } from '@raydium-io/raydium-sdk-v2'
import { NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token'
import BN from 'bn.js'

export const PRIORITY = { units: 400000, microLamports: 150000 }
export const SOL = NATIVE_MINT.toBase58()

const platformCache = new Map()
export async function platformFeeRate(conn, platformId) {
  const k = platformId.toBase58()
  if (!platformCache.has(k)) {
    const a = await conn.getAccountInfo(platformId)
    if (!a) throw new Error('StonkFun platform account not found')
    platformCache.set(k, PlatformConfig.decode(a.data))
  }
  return platformCache.get(k).feeRate
}

// Every trade is a swap between SOL and the coin. Raydium's trade API finds the route: SOL to the coin's
// quote asset (a stock token, STONK ...) and on into the coin, on its curve or in its pool after graduation.
// `api(path, body?)` fetches from the trade API (the site goes through /api/swap on its own server).
// `tokenProgram` is the token program of the coin; StonkFun coins are Token-2022 mints.
export async function buildPoolSwap(api, { owner, inputMint, outputMint, amountRaw, slippageBps = 300, tokenProgram }) {
  const q = await api(`/compute/swap-base-in?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${slippageBps}&txVersion=V0`)
  if (!q?.success) throw new Error('No route for this coin right now')
  const me = new PublicKey(owner)
  const prog = tokenProgram ? new PublicKey(tokenProgram) : TOKEN_PROGRAM_ID
  const ata = m => getAssociatedTokenAddressSync(new PublicKey(m), me, false, prog).toBase58()
  const inSol = inputMint === SOL, outSol = outputMint === SOL
  const t = await api('/transaction/swap-base-in', {
    computeUnitPriceMicroLamports: String(PRIORITY.microLamports), swapResponse: q, txVersion: 'V0', wallet: me.toBase58(),
    wrapSol: inSol, unwrapSol: outSol, inputAccount: inSol ? undefined : ata(inputMint),
  })
  if (!t?.success || !t.data?.length) throw new Error(t?.msg || 'Raydium could not build the swap')
  return { transactions: t.data.map(d => VersionedTransaction.deserialize(Buffer.from(d.transaction, 'base64'))), quote: q.data }
}

// A StonkFun launch: a fixed-supply Token-2022 coin on a LaunchLab curve under StonkFun's platform,
// paired with `preset.quote`. The curve size is copied from the newest StonkFun launch on the same pair,
// because StonkFun only accepts its own curve sizes. `fee` is the holder-reward transfer fee
// ({ feeBps, maxFee }); leave it out for a coin with no transfer fee. A first buy is only possible when the pair is SOL.
export async function buildLaunch(r, conn, { platformId, preset, fee, name, symbol, uri, buySol, pair = Keypair.generate() }) {
  const programId = LAUNCHPAD_PROGRAM
  const pid = new PublicKey(platformId), configId = new PublicKey(preset.configId)
  const cfgAcc = await conn.getAccountInfo(configId)
  if (!cfgAcc) throw new Error('LaunchLab has no curve for this pair')
  const configInfo = LaunchpadConfig.decode(cfgAcc.data)
  const buy = preset.quote === SOL ? Math.max(0, Number(buySol) || 0) : 0
  const { transactions, extInfo } = await r.launchpad.createLaunchpad({
    programId, mintA: pair.publicKey, decimals: 6, name, symbol, uri, migrateType: 'cpmm',
    configId, configInfo, mintBDecimals: preset.decimals, mintBProgram: new PublicKey(preset.program), skipCheckMintB: true,
    platformId: pid, platformFeeRate: await platformFeeRate(conn, pid),
    txVersion: TxVersion.V0, slippage: new BN(500), buyAmount: new BN(Math.round(buy * 1e9)),
    supply: new BN(preset.supply), totalSellA: new BN(preset.totalSellA), totalFundRaisingB: new BN(preset.totalFundRaisingB),
    totalLockedAmount: new BN(0), cliffPeriod: new BN(0), unlockPeriod: new BN(0),
    token2022: true, transferFeeExtensionParams: { transferFeeBasePoints: Number(fee?.feeBps || 0), maxinumFee: new BN(fee?.feeBps ? fee.maxFee : 0) },
    createOnly: !(buy > 0), extraSigners: [pair], computeBudgetConfig: { units: 600000, microLamports: 150000 },
  })
  return { transactions, signers: [pair], mint: pair.publicKey.toBase58(), poolId: extInfo.address.poolId.toBase58() }
}
