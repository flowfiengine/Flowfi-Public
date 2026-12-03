import { z } from "zod";
import { Flux, type FluxOptions, type TradeCheckData } from "flowfi";

/**
 * FLUX for Solana Agent Kit: a safety check before every buy.
 *
 * ```ts
 * import { SolanaAgentKit } from "solana-agent-kit";
 * import TokenPlugin from "@solana-agent-kit/plugin-token";
 * import { createFluxPlugin } from "flowfi-solana-agent-kit";
 *
 * const agent = new SolanaAgentKit(wallet, rpcUrl, {})
 *   .use(TokenPlugin)
 *   .use(createFluxPlugin({ pay, guardTrades: true })); // every buy asks FLUX first; only GO goes through
 * ```
 *
 * FLUX answers GO, CAUTION or STOP for one token and one buy size, with the reasons (price impact and pool depth at that
 * size, mint and freeze authority, holder concentration, the last hour of trading). It is read only: it never signs or
 * places a trade. Paid per answer over x402 ($0.02 in USDC), or free with limits. https://flowfiengine.app/flux/connect
 */

export type Verdict = TradeCheckData["verdict"];

/** The minimal parts of a Solana Agent Kit agent this plugin touches (kept structural, so any 2.x version works). */
export interface AgentLike {
  methods: Record<string, (...args: any[]) => any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  actions: { name: string; handler: (agent: any, input: Record<string, any>) => Promise<Record<string, any>> }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface FluxPluginOptions extends FluxOptions {
  /** Check every buy made through the token plugin (the `trade` method and the TRADE action). Default false. */
  guardTrades?: boolean;
  /** Verdicts that let a guarded buy through. Default ["GO"]. Add "CAUTION" to allow it too. STOP is never allowed. */
  allow?: Verdict[];
  /** The buy size FLUX checks when it can't be worked out (an input token other than SOL, USDC or USDT). Default 100. */
  fallbackSizeUsd?: number;
  /** SOL's price in US dollars, for sizing buys paid in SOL. Default: Jupiter's free price API. */
  solUsd?: () => Promise<number | null>;
  /** A ready client instead of building one from the options above (tests, or one Flux shared across plugins). */
  flux?: Pick<Flux, "checkTrade">;
}

const SOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A buy FLUX didn't clear. `verdict`, `reasons` and `link` say why; nothing was sent to the chain. */
export class FluxBlockedError extends Error {
  readonly code = "FLUX_BLOCKED";
  constructor(readonly verdict: Verdict, readonly reasons: string[], readonly link: string, readonly headline: string) {
    super(`FLUX said ${verdict}: ${headline} Buy not sent. Proof: ${link}`);
    this.name = "FluxBlockedError";
  }
}

const str = (v: unknown): string => (v && typeof v === "object" && "toBase58" in v && typeof (v as { toBase58: unknown }).toBase58 === "function" ? (v as { toBase58(): string }).toBase58() : String(v ?? ""));

async function jupiterSolUsd(): Promise<number | null> {
  try {
    const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL}`, { signal: AbortSignal.timeout(5_000) });
    const json = (await res.json()) as Record<string, { usdPrice?: number }>;
    const p = Number(json?.[SOL]?.usdPrice);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/** The buy's size in US dollars, from the input token and amount. null = can't tell (the fallback size is checked). */
export async function buySizeUsd(inputMint: string, inputAmount: number, solUsd: () => Promise<number | null>): Promise<number | null> {
  if (!(inputAmount > 0)) return null;
  if (STABLES.has(inputMint)) return inputAmount;
  if (inputMint === SOL) {
    const p = await solUsd();
    return p ? inputAmount * p : null;
  }
  return null;
}

/** Creates the FLUX plugin. Use it after the token plugin when `guardTrades` is on. */
export function createFluxPlugin(options: FluxPluginOptions = {}) {
  const flux = options.flux ?? new Flux(options);
  const allow = new Set<Verdict>((options.allow ?? ["GO"]).filter(v => v !== "STOP"));
  const fallback = options.fallbackSizeUsd ?? 100;
  const solUsd = options.solUsd ?? jupiterSolUsd;

  async function check(mint: string, amountUsd: number) {
    const answer = await flux.checkTrade(mint, { amountUsd });
    if (!answer.data) throw new Error("FLUX gave no verdict for this token.");
    return answer.data;
  }

  /** Throws FluxBlockedError unless FLUX clears this buy. Sells (to SOL, USDC or USDT) are never checked. */
  async function guardBuy(outputMint: string, inputAmount: number, inputMint: string): Promise<TradeCheckData | null> {
    if (outputMint === SOL || STABLES.has(outputMint) || !MINT.test(outputMint)) return null;
    const size = (await buySizeUsd(inputMint, inputAmount, solUsd)) ?? fallback;
    const d = await check(outputMint, Math.max(1, Math.round(size * 100) / 100));
    if (!allow.has(d.verdict)) throw new FluxBlockedError(d.verdict, d.reasons, d.link, d.headline);
    return d;
  }

  const checkAction = {
    name: "FLUX_CHECK_TRADE",
    similes: ["is this token safe to buy", "check token before buying", "rug check", "safety check before trade", "should I buy this token", "flux check"],
    description:
      "Before buying a Solana token, ask FLUX (FlowFi) whether the buy is safe at this size, right now. Answers GO, CAUTION or STOP with reasons: price impact and pool depth at that size, mint and freeze authority, holder concentration, and the last hour of trading. Read only, never trades. Information only, not financial advice.",
    examples: [[{
      input: { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", amountUsd: 200 },
      output: { status: "success", verdict: "GO", headline: "Go: deep pool, authorities off.", reasons: [], link: "https://flowfiengine.app/flux/guard/JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN?usd=200" },
      explanation: "Check a $200 buy of JUP before placing it.",
    }]],
    schema: z.object({
      mint: z.string().regex(MINT, "A Solana token address (32-44 base58 characters)."),
      amountUsd: z.number().positive().max(1_000_000).optional().describe("Buy size in US dollars. Default 100."),
    }),
    handler: async (_agent: unknown, input: Record<string, unknown>) => {
      const d = await check(String(input.mint), typeof input.amountUsd === "number" ? input.amountUsd : 100);
      return { verdict: d.verdict, headline: d.headline, reasons: d.reasons, priceImpactPct: d.priceImpactPct, link: d.link, observedAt: d.observedAt };
    },
  };

  return {
    name: "flux",
    methods: {
      /** FLUX's verdict for one buy: `await agent.methods.fluxCheckTrade(agent, mint, 50)`. */
      fluxCheckTrade: (_agent: unknown, mint: string, amountUsd = 100) => check(str(mint), amountUsd),
    },
    actions: [checkAction],
    initialize(agent: AgentLike) {
      if (!options.guardTrades) return;
      // Wrap the token plugin's buy paths, if it is already in use: the method agents call directly and the TRADE action an
      // LLM picks. Without the token plugin there is nothing to wrap; the check action and method still work.
      const trade = agent.methods.trade;
      if (typeof trade === "function") {
        agent.methods.trade = async (a: unknown, outputMint: unknown, inputAmount: number, inputMint?: unknown, slippageBps?: number) => {
          await guardBuy(str(outputMint), inputAmount, inputMint === undefined ? STABLES.values().next().value as string : str(inputMint));
          return trade(a, outputMint, inputAmount, inputMint, slippageBps);
        };
      }
      for (const action of agent.actions) {
        if (action.name !== "TRADE") continue;
        const handler = action.handler;
        action.handler = async (a, input) => {
          await guardBuy(str(input.outputMint), Number(input.inputAmount), input.inputMint ? str(input.inputMint) : SOL);
          return handler(a, input);
        };
      }
    },
  };
}

export default createFluxPlugin;
