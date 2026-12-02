// A small trading agent's safety step: ask FLUX before every buy, pay $0.02 per answer in USDC on Solana (x402).
//
//   npm i flowfi @x402/svm @solana/kit
//   AGENT_KEYPAIR=/path/to/keypair.json node examples/flux-trade-agent.mjs <mint> [amountUsd]
//
// The keypair is your agent's own Solana wallet (a JSON array of 64 bytes, as `solana-keygen` writes it). It needs a
// little USDC; the x402 facilitator pays the network fee. FlowFi never sees the key.
import { readFile } from "node:fs/promises";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { toClientSvmSigner } from "@x402/svm";
import { createSvmClient } from "@x402/svm/client";
import { Flux, FluxPaymentError, payWith } from "flowfi";

const [mint, amount = "100"] = process.argv.slice(2);
const bytes = Uint8Array.from(JSON.parse(await readFile(process.env.AGENT_KEYPAIR, "utf8")));
const signer = toClientSvmSigner(await createKeyPairSignerFromBytes(bytes));

// The one line: FLUX pays for itself, never more than 5 cents an answer.
const flux = new Flux({ pay: payWith(createSvmClient({ signer })), maxUsdPerAnswer: 0.05 });

try {
  const { data, text, receipt } = await flux.checkTrade(mint, { amountUsd: Number(amount) });
  console.log(text);
  if (receipt) console.log(`Paid on chain: ${receipt.transaction}`);
  if (data.verdict === "GO") console.log("→ OK to place the buy.");
  else if (data.verdict === "CAUTION") console.log("→ Smaller size, or skip.");
  else console.log("→ Don't buy.");
} catch (err) {
  if (err instanceof FluxPaymentError) console.log("Not paid:", err.message);
  else throw err;
}
