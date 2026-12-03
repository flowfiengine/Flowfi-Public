// A Solana Agent Kit agent that asks FLUX before every buy and pays $0.02 per answer in USDC (x402).
//
//   npm i solana-agent-kit @solana-agent-kit/plugin-token flowfi-solana-agent-kit @x402/svm @solana/kit
//   AGENT_KEYPAIR=/path/to/keypair.json RPC_URL=https://api.mainnet-beta.solana.com node examples/guarded-agent.mjs <mint> <usdc>
//
// The keypair is your agent's own wallet. FlowFi never sees it: x402 payments are signed locally, and FLUX never trades.
import { readFile } from "node:fs/promises";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import TokenPlugin from "@solana-agent-kit/plugin-token";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { toClientSvmSigner } from "@x402/svm";
import { createSvmClient } from "@x402/svm/client";
import { payWith } from "flowfi";
import { createFluxPlugin, FluxBlockedError } from "flowfi-solana-agent-kit";

const [mint, usdc = "10"] = process.argv.slice(2);
const bytes = Uint8Array.from(JSON.parse(await readFile(process.env.AGENT_KEYPAIR, "utf8")));
const pay = payWith(createSvmClient({ signer: toClientSvmSigner(await createKeyPairSignerFromBytes(bytes)) }));

const agent = new SolanaAgentKit(new KeypairWallet(Keypair.fromSecretKey(bytes), process.env.RPC_URL), process.env.RPC_URL, {})
  .use(TokenPlugin)
  .use(createFluxPlugin({ pay, maxUsdPerAnswer: 0.05, guardTrades: true })); // only GO buys go through

try {
  const sig = await agent.methods.trade(agent, new PublicKey(mint), Number(usdc)); // paid in USDC
  console.log("FLUX said GO. Bought:", sig);
} catch (err) {
  if (err instanceof FluxBlockedError) console.log(err.message, "\n" + err.reasons.map(r => `- ${r}`).join("\n"));
  else throw err;
}
