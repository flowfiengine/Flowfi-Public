# flowfi-solana-agent-kit

**FLUX for [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit): a safety check before every buy.**

Your agent can read a chart. FLUX tells it when the chart is lying. Before a Solana buy, FLUX answers **GO**, **CAUTION** or **STOP** for that token at that size, with the reasons:

- price impact and pool depth at the size you're buying
- mint and freeze authority
- holder concentration
- the last hour of trading

FLUX is read only. It never signs and never places a trade. It's paid per answer: $0.02 in USDC over [x402](https://x402.org), with no account and no API key. There's also a free tier (10 answers a day, 15 minutes delayed) or a FlowFi API key.

## Install

```bash
npm i flowfi-solana-agent-kit solana-agent-kit @solana-agent-kit/plugin-token
```

## Guard every buy (one line)

```ts
import { SolanaAgentKit } from "solana-agent-kit";
import TokenPlugin from "@solana-agent-kit/plugin-token";
import { createFluxPlugin } from "flowfi-solana-agent-kit";

const agent = new SolanaAgentKit(wallet, rpcUrl, {})
  .use(TokenPlugin)                                     // first
  .use(createFluxPlugin({ pay, guardTrades: true }));   // then FLUX
```

With `guardTrades: true`, the token plugin's `trade` method and its `TRADE` action (the one an LLM picks) both ask FLUX first:

- **GO**: the buy goes through unchanged.
- **CAUTION / STOP**: nothing is sent. A `FluxBlockedError` explains the verdict, gives the reasons, and links to the proof.
- Sells (to SOL, USDC or USDT) are never checked.

Pass `allow: ["GO", "CAUTION"]` to let CAUTION through too. STOP is never allowed.

## Or just ask

The plugin adds a `FLUX_CHECK_TRADE` action for LLM tool use (LangChain, Vercel AI, OpenAI tools through Solana Agent Kit) and a method:

```ts
const check = await agent.methods.fluxCheckTrade(agent, mint, 50); // $50 buy
if (check.verdict !== "GO") return;
```

## Paying

`pay` is any x402 signer. Use the `payWith` helper from [`flowfi`](https://www.npmjs.com/package/flowfi):

```ts
import { payWith } from "flowfi";
import { createSvmClient } from "@x402/svm/client";
const pay = payWith(createSvmClient({ signer }));       // your agent's own wallet signs; FlowFi never sees a key
createFluxPlugin({ pay, maxUsdPerAnswer: 0.05, guardTrades: true });
```

Prefer an API key? Pass `apiKey` instead (free at https://flowfiengine.app/developers).

| Option | Default | What it does |
| --- | --- | --- |
| `guardTrades` | `false` | Check every buy made through the token plugin |
| `allow` | `["GO"]` | Verdicts that let a guarded buy through |
| `fallbackSizeUsd` | `100` | Size checked when the input token isn't SOL, USDC or USDT |
| `solUsd` | Jupiter price API | SOL price, used to size buys paid in SOL |
| `pay`, `apiKey`, `maxUsdPerAnswer` | | Passed to the `flowfi` FLUX client |

A full example is in [`examples/guarded-agent.mjs`](examples/guarded-agent.mjs).

Every answer links to its proof on flowfiengine.app. Information only, not financial advice. DYOR.

MIT · [FLUX guide](https://flowfiengine.app/flux/connect)
