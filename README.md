# Paired (getpaired.xyz)

Swipe-to-trade app and launcher for StonkFun coins (Solana memecoins paired with tokenized stocks, STONK or SOL, on Raydium LaunchLab).
Independent project, not run by StonkFun.

- `server/stonk.js` reads StonkFun's two LaunchLab platforms from Raydium's index.
- Trades are SOL swaps routed by Raydium's trade API (`shared/build.js`).
- Launches use StonkFun's reward platform config (1% holder-reward transfer fee) and copy the curve size of the newest launch on the chosen pair.
- `GET /api/selftest/buy|sell|launch` simulates the site's transactions on mainnet without signing or sending anything.

Run: `npm ci && npm run build && npm start`. Set `RPC_URL` (private RPC) and `DATABASE_URL` (Postgres).
