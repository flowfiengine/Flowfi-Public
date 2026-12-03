import assert from "node:assert/strict";
import { test } from "node:test";
import { SolanaAgentKit } from "solana-agent-kit";
import { buySizeUsd, createFluxPlugin, FluxBlockedError } from "../dist/esm/index.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

/** A fake FLUX that answers `verdict` and records what it was asked. */
function fakeFlux(verdict) {
  const asked = [];
  return {
    asked,
    checkTrade: async (mint, { amountUsd }) => {
      asked.push({ mint, amountUsd });
      return { text: "", receipt: null, data: { v: 1, tool: "check_trade", mint, verdict, symbol: "JUP", amountUsd, priceImpactPct: 0.1, sizeOfPoolPct: 0.01, reasons: verdict === "GO" ? [] : ["Mint authority is still on."], headline: `${verdict}.`, link: `https://flowfiengine.app/flux/guard/${mint}?usd=${amountUsd}`, observedAt: "2026-12-03T13:00:00Z" } };
    },
  };
}
const pk = s => ({ toBase58: () => s, toString: () => s });

/** A token plugin stand-in with the same names and arguments as @solana-agent-kit/plugin-token's trade path. */
function tokenPlugin(sent) {
  return {
    name: "token",
    methods: { trade: async (_a, outputMint, inputAmount, inputMint) => { sent.push({ out: outputMint.toBase58(), inputAmount, in: inputMint?.toBase58() }); return "sig"; } },
    actions: [{ name: "TRADE", similes: [], description: "", examples: [], schema: { parse: x => x }, handler: async (_a, input) => { sent.push({ out: input.outputMint, inputAmount: input.inputAmount, in: input.inputMint }); return { status: "success", transaction: "sig" }; } }],
    initialize() {},
  };
}
const agentWith = (verdict, opts = {}) => {
  const flux = fakeFlux(verdict), sent = [];
  const agent = new SolanaAgentKit({ publicKey: pk("Wallet111111111111111111111111111111111111"), signTransaction: async t => t, signAllTransactions: async t => t, sendTransaction: async () => "x" }, "http://127.0.0.1:8899", {});
  agent.use(tokenPlugin(sent)).use(createFluxPlugin({ flux, guardTrades: true, solUsd: async () => 200, ...opts }));
  return { agent, flux, sent };
};

test("GO lets the buy through, sized in dollars from SOL or USDC", async () => {
  const { agent, flux, sent } = agentWith("GO");
  assert.equal(await agent.methods.trade(agent, pk(MINT), 0.5, pk(SOL)), "sig");
  await agent.actions.find(a => a.name === "TRADE").handler(agent, { outputMint: MINT, inputAmount: 25, inputMint: USDC });
  assert.deepEqual(flux.asked, [{ mint: MINT, amountUsd: 100 }, { mint: MINT, amountUsd: 25 }]);
  assert.equal(sent.length, 2);
});

test("STOP and CAUTION block the buy before anything is sent; CAUTION can be allowed, STOP never", async () => {
  for (const v of ["STOP", "CAUTION"]) {
    const { agent, sent } = agentWith(v);
    await assert.rejects(agent.methods.trade(agent, pk(MINT), 10, pk(USDC)), e => e instanceof FluxBlockedError && e.verdict === v && /Buy not sent/.test(e.message));
    await assert.rejects(agent.actions.find(a => a.name === "TRADE").handler(agent, { outputMint: MINT, inputAmount: 1 }), FluxBlockedError);
    assert.equal(sent.length, 0);
  }
  const caution = agentWith("CAUTION", { allow: ["GO", "CAUTION"] });
  assert.equal(await caution.agent.methods.trade(caution.agent, pk(MINT), 10, pk(USDC)), "sig");
  const stop = agentWith("STOP", { allow: ["GO", "CAUTION", "STOP"] });
  await assert.rejects(stop.agent.methods.trade(stop.agent, pk(MINT), 10, pk(USDC)), FluxBlockedError);
});

test("sells are never checked; an unknown size checks the fallback", async () => {
  const { agent, flux, sent } = agentWith("STOP");
  await agent.methods.trade(agent, pk(USDC), 10, pk(MINT));
  await agent.methods.trade(agent, pk(SOL), 10, pk(MINT));
  assert.equal(flux.asked.length, 0);
  assert.equal(sent.length, 2);
  const other = agentWith("GO");
  await other.agent.methods.trade(other.agent, pk(MINT), 1000, pk("Bonk1111111111111111111111111111111111111111"));
  assert.equal(other.flux.asked[0].amountUsd, 100);
  assert.equal(await buySizeUsd(SOL, 2, async () => null), null);
  assert.equal(await buySizeUsd(USDC, 0, async () => 1), null);
});

test("without guardTrades nothing is wrapped; the check action and method still answer", async () => {
  const flux = fakeFlux("CAUTION"), sent = [];
  const agent = new SolanaAgentKit({ publicKey: pk("W"), signTransaction: async t => t, signAllTransactions: async t => t, sendTransaction: async () => "x" }, "http://127.0.0.1:8899", {});
  agent.use(tokenPlugin(sent)).use(createFluxPlugin({ flux }));
  assert.equal(await agent.methods.trade(agent, pk(MINT), 1, pk(USDC)), "sig");
  const action = agent.actions.find(a => a.name === "FLUX_CHECK_TRADE");
  assert.ok(action.schema.safeParse({ mint: MINT, amountUsd: 50 }).success);
  assert.ok(!action.schema.safeParse({ mint: "nope" }).success);
  const out = await action.handler(agent, { mint: MINT, amountUsd: 50 });
  assert.equal(out.verdict, "CAUTION");
  assert.equal((await agent.methods.fluxCheckTrade(agent, MINT, 30)).amountUsd, 30);
});
