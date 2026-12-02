import { DEFAULT_BASE_URL, FlowFiError } from "./client.js";

/**
 * FLUX for agents: FlowFi's MCP connector (/api/mcp) as plain method calls, with x402 payments handled for you.
 *
 * ```ts
 * import { Flux } from "flowfi";
 * const flux = new Flux({ pay });                 // pay: your x402 signer (see README: "Pay per answer")
 * const check = await flux.checkTrade(mint, { amountUsd: 50 });
 * if (check.data?.verdict !== "GO") return;       // don't buy
 * ```
 *
 * Paying: when FLUX answers 402, the SDK reads the price, checks it against `maxUsdPerAnswer`, asks your `pay` function for
 * a signed x402 payment (USDC on Solana, scheme "exact") and sends the call again with it. Your wallet signs; the SDK never
 * sees a key and FlowFi never holds one. Each payment pays for exactly one answer, and nothing is charged when the answer
 * fails. Zero dependencies: bring any x402 signer (for example @x402/svm), or a fetch that already pays (@x402/fetch).
 */

/** One way to pay, as FLUX's 402 answer offers it (x402 v2 PaymentRequirements). */
export interface FluxPaymentOption {
  scheme: string;
  network: string;
  /** Atomic units of `asset` (USDC has 6 decimals: "20000" = $0.02). */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
/** FLUX's 402 answer (x402 v2 PaymentRequired), decoded from the PAYMENT-REQUIRED header. */
export interface FluxPaymentRequired {
  x402Version: number;
  error?: string;
  resource?: { url: string; description?: string; mimeType?: string };
  accepts: FluxPaymentOption[];
}
/**
 * Your x402 signer: given what FLUX asks for, return the PAYMENT-SIGNATURE header value (base64 x402 PaymentPayload) for one
 * of `required.accepts` (the SDK passes the option it picked as `option`). Throw to refuse.
 */
export type FluxPay = (required: FluxPaymentRequired, option: FluxPaymentOption, tool: FluxTool) => Promise<string>;

export type FluxTool = "whats_moving" | "check_project" | "results" | "early_radar" | "check_trade";

export interface FluxOptions {
  /** A FlowFi API key (ffi_…). Optional: without one you get the free tier (10 answers a day, 15 minutes delayed), then x402. */
  apiKey?: string;
  /** Your x402 signer. Without it, a paid answer throws FlowFiError("payment_required") with the price in `payment`. */
  pay?: FluxPay;
  /** The most the SDK will pay for one answer, in US dollars. Default 0.10. A higher price throws instead of paying. */
  maxUsdPerAnswer?: number;
  /** Defaults to https://flowfiengine.app. */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** A custom fetch (tests, proxies, or one that already pays such as @x402/fetch's wrapFetchWithPayment). */
  fetch?: typeof fetch;
}

/** One FLUX answer: `text` is what an assistant shows; `data` is the same answer as data (check_trade: the verdict). */
export interface FluxAnswer<D = Record<string, unknown>> {
  text: string;
  data: D | null;
  /** Set when this answer was paid over x402: the settlement FLUX returned (transaction, network, payer). */
  receipt: FluxReceipt | null;
}
export interface FluxReceipt { success: boolean; transaction: string; network: string; payer?: string }

/** check_trade's data: the verdict for one buy of one size. */
export interface TradeCheckData {
  v: 1;
  tool: "check_trade";
  mint: string;
  verdict: "GO" | "CAUTION" | "STOP";
  symbol: string;
  amountUsd: number;
  priceImpactPct: number | null;
  sizeOfPoolPct: number | null;
  /** Most serious first. */
  reasons: string[];
  headline: string;
  link: string;
  observedAt: string;
}

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** USDC on Solana mainnet: the only asset and network FLUX prices in today. */
const USDC_SOLANA = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

const b64decode = (s: string): string => {
  const g = globalThis as { atob?: (s: string) => string; Buffer?: { from(s: string, e: string): { toString(e: string): string } } };
  if (g.Buffer) return g.Buffer.from(s, "base64").toString("utf8");
  if (g.atob) return decodeURIComponent(escape(g.atob(s)));
  throw new Error("No base64 decoder available.");
};
const decodeHeader = <T>(v: string | null): T | null => {
  if (!v) return null;
  try { return JSON.parse(b64decode(v.trim())) as T; } catch { return null; }
};

const b64encode = (s: string): string => {
  const g = globalThis as { btoa?: (s: string) => string; Buffer?: { from(s: string, e: string): { toString(e: string): string } } };
  if (g.Buffer) return g.Buffer.from(s, "utf8").toString("base64");
  if (g.btoa) return g.btoa(Array.from(new TextEncoder().encode(s), b => String.fromCharCode(b)).join(""));
  throw new Error("No base64 encoder available.");
};

/**
 * Turns any x402 client (anything with createPaymentPayload, such as `createSvmClient({ signer })` from @x402/svm/client)
 * into FLUX's `pay`. The client only ever sees the one option the SDK picked and checked against maxUsdPerAnswer.
 *
 * ```ts
 * const flux = new Flux({ pay: payWith(createSvmClient({ signer: toClientSvmSigner(keypair) })) });
 * ```
 */
export function payWith(client: { createPaymentPayload(required: never): Promise<unknown> }): FluxPay {
  return async (required, option) => {
    const payload = await client.createPaymentPayload({ ...required, accepts: [option] } as never);
    return b64encode(JSON.stringify(payload));
  };
}

/** The price of one option in US dollars (USDC on Solana mainnet only), or null for one the SDK won't pay. */
export function optionUsd(o: FluxPaymentOption): number | null {
  if (o.network !== SOLANA_MAINNET || o.asset !== USDC_SOLANA || !/^[0-9]{1,30}$/.test(o.amount)) return null;
  return Number(o.amount) / 1e6;
}

export class Flux {
  private readonly apiKey: string | undefined;
  private readonly pay: FluxPay | undefined;
  private readonly maxUsd: number;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private id = 0;

  constructor(options: FluxOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.pay = options.pay;
    const cap = options.maxUsdPerAnswer ?? 0.1;
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0) throw new Error("maxUsdPerAnswer must be a number of US dollars, 0 or more.");
    this.maxUsd = cap;
    this.url = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/api/mcp`;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    const f = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!f) throw new Error("No fetch available: use Node 18+ or pass options.fetch.");
    this.fetchImpl = f.bind(globalThis);
  }

  /** Safety check before a buy: GO, CAUTION or STOP for this size, with the reasons. Paid ($0.02 over x402, or an API key). */
  checkTrade(mint: string, params: { amountUsd?: number } = {}): Promise<FluxAnswer<TradeCheckData>> {
    if (typeof mint !== "string" || !MINT.test(mint)) return Promise.reject(new FlowFiError({ code: "bad_request", message: "Pass a Solana mint address (32–44 base58 characters)." }));
    return this.call<TradeCheckData>("check_trade", { address: mint, ...(params.amountUsd !== undefined ? { amount_usd: params.amountUsd } : {}) });
  }
  /** FlowFi's three checks on one Solana project (capital flow, social attention, security check). */
  checkProject(mint: string): Promise<FluxAnswer> {
    if (typeof mint !== "string" || !MINT.test(mint)) return Promise.reject(new FlowFiError({ code: "bad_request", message: "Pass a Solana mint address (32–44 base58 characters)." }));
    return this.call("check_project", { address: mint });
  }
  /** The projects on FlowFi's LIVE map, ranked by capital flow in the last hour. `limit` 1–10. */
  whatsMoving(params: { limit?: number } = {}): Promise<FluxAnswer> { return this.call("whats_moving", params.limit ? { limit: params.limit } : {}); }
  /** Projects on FlowFi's Early Radar, before they reach the LIVE map. Paid. `limit` 1–10. */
  earlyRadar(params: { limit?: number } = {}): Promise<FluxAnswer> { return this.call("early_radar", params.limit ? { limit: params.limit } : {}); }
  /** FlowFi's track record (Results). */
  results(): Promise<FluxAnswer> { return this.call("results", {}); }

  /** Any FLUX tool by name. Pays once over x402 when FLUX asks and `pay` is set. */
  async call<D = Record<string, unknown>>(tool: FluxTool, args: Record<string, unknown>): Promise<FluxAnswer<D>> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "tools/call", params: { name: tool, arguments: args } });
    let res = await this.post(body, null);
    let paid = false;
    if (res.status === 402) {
      const required = decodeHeader<FluxPaymentRequired>(res.headers.get("payment-required"));
      const option = required?.accepts?.find(o => o.scheme === "exact" && optionUsd(o) !== null) ?? null;
      const usd = option ? optionUsd(option) : null;
      const message = await errorMessage(res);
      if (!required || !option || usd === null) throw paymentError("payment_required", message ?? "FLUX asked for a payment this SDK can't read.", required);
      if (!this.pay) throw paymentError("payment_required", `${message ?? "This answer needs a payment."} Price: $${usd}. Pass { pay } to pay over x402, or use a FlowFi API key.`, required);
      if (usd > this.maxUsd) throw paymentError("payment_required", `FLUX asks $${usd} for this answer, over your maxUsdPerAnswer ($${this.maxUsd}). Nothing was paid.`, required);
      const signature = await this.pay(required, option, tool);
      res = await this.post(body, signature);
      paid = true;
      if (res.status === 402) throw paymentError("payment_failed", (await errorMessage(res)) ?? "FLUX didn't accept the payment. Nothing was charged.", decodeHeader<FluxPaymentRequired>(res.headers.get("payment-required")));
    }
    const json = await res.json().catch(() => null) as { result?: { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }; error?: { message?: string } } | null;
    if (!res.ok || !json || json.error) {
      throw new FlowFiError({ code: res.status === 429 ? "rate_limited" : res.status >= 500 ? "unavailable" : "invalid_response", status: res.status, message: json?.error?.message ?? `FLUX answered ${res.status}.` });
    }
    const text = (json.result?.content ?? []).filter(c => c.type === "text").map(c => c.text ?? "").join("\n");
    if (json.result?.isError) throw new FlowFiError({ code: /unknown tool/i.test(text) ? "not_found" : "unavailable", status: res.status, message: text || "FLUX couldn't answer." });
    const receipt = paid ? decodeHeader<FluxReceipt>(res.headers.get("payment-response")) : null;
    return { text, data: (json.result?.structuredContent ?? null) as D | null, receipt };
  }

  private async post(body: string, paymentSignature: string | null): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (paymentSignature) headers["PAYMENT-SIGNATURE"] = paymentSignature;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(this.url, { method: "POST", headers, body, signal: ctrl.signal });
    } catch (err) {
      if (ctrl.signal.aborted) throw new FlowFiError({ code: "timeout", message: `FLUX didn't answer within ${this.timeoutMs} ms.` });
      throw new FlowFiError({ code: "network_error", message: `Could not reach FLUX: ${(err as Error)?.message ?? String(err)}`, cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
}

async function errorMessage(res: Response): Promise<string | null> {
  const j = await res.clone().json().catch(() => null) as { error?: { message?: string } } | null;
  return j?.error?.message ?? null;
}

/** A FlowFiError for a payment that wasn't made, carrying FLUX's price so the caller can decide. */
export class FluxPaymentError extends FlowFiError {
  readonly payment: FluxPaymentRequired | null;
  constructor(code: "payment_required" | "payment_failed", message: string, payment: FluxPaymentRequired | null) {
    super({ code: code as never, status: 402, message });
    this.name = "FluxPaymentError";
    this.payment = payment;
  }
}
const paymentError = (code: "payment_required" | "payment_failed", message: string, payment: FluxPaymentRequired | null) => new FluxPaymentError(code, message, payment);
