import { test } from "node:test";
import assert from "node:assert/strict";
import { Flux, FluxPaymentError, optionUsd, payWith } from "../dist/esm/index.js";

const MINT = "FFiTest111111111111111111111111111111111111A";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64");
const option = (amount = "20000") => ({ scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount, asset: USDC, payTo: "3LNBPjVCuZhx8fhD1gohRau4tjBy9V6kN5ZCwjzT4syP", maxTimeoutSeconds: 120, extra: { feePayer: "Fee1111111111111111111111111111111111111111" } });
const required = (amount) => ({ x402Version: 2, error: "payment_required", accepts: [option(amount)] });
const r402 = (amount) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "This answer needs a payment over x402, or a FlowFi API key." } }), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": b64(required(amount)) } });
const data = { v: 1, tool: "check_trade", mint: MINT, verdict: "GO", symbol: "TEST", amountUsd: 50, priceImpactPct: 0.4, sizeOfPoolPct: 0.02, reasons: ["ok"], headline: "Go", link: "x", observedAt: "t" };
const ok = (headers = {}) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "FLUX trade check: GO" }], isError: false, structuredContent: data } }), { status: 200, headers: { "content-type": "application/json", ...headers } });

function mockFetch(answers) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return answers[Math.min(calls.length - 1, answers.length - 1)]; };
  fn.calls = calls;
  return fn;
}

test("checkTrade: MCP tools/call to /api/mcp with the MCP Accept header", async () => {
  const f = mockFetch([ok()]);
  const a = await new Flux({ fetch: f, apiKey: "ffi_" + "a".repeat(43) }).checkTrade(MINT, { amountUsd: 50 });
  assert.equal(f.calls[0].url, "https://flowfiengine.app/api/mcp");
  const body = JSON.parse(f.calls[0].init.body);
  assert.equal(body.method, "tools/call");
  assert.deepEqual(body.params, { name: "check_trade", arguments: { address: MINT, amount_usd: 50 } });
  assert.equal(f.calls[0].init.headers.Accept, "application/json, text/event-stream");
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer ffi_" + "a".repeat(43));
  assert.equal(a.data.verdict, "GO");
  assert.equal(a.receipt, null);
});

test("402: pays once with the signer, retries with PAYMENT-SIGNATURE, returns the receipt", async () => {
  const receipt = { success: true, transaction: "5sig", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: "Payer111" };
  const f = mockFetch([r402("20000"), ok({ "PAYMENT-RESPONSE": b64(receipt) })]);
  const seen = [];
  const pay = async (req, opt, tool) => { seen.push({ req, opt, tool }); return "signed-payment"; };
  const a = await new Flux({ fetch: f, pay }).checkTrade(MINT);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].init.headers["PAYMENT-SIGNATURE"], "signed-payment");
  assert.equal(f.calls[0].init.body, f.calls[1].init.body);
  assert.equal(seen[0].tool, "check_trade");
  assert.equal(seen[0].opt.amount, "20000");
  assert.deepEqual(a.receipt, receipt);
});

test("never pays over maxUsdPerAnswer, and never without a signer", async () => {
  let paid = 0;
  const pay = async () => { paid++; return "x"; };
  await assert.rejects(new Flux({ fetch: mockFetch([r402("500000")]), pay, maxUsdPerAnswer: 0.1 }).checkTrade(MINT), e => e instanceof FluxPaymentError && /over your maxUsdPerAnswer/.test(e.message) && e.payment.accepts[0].amount === "500000");
  assert.equal(paid, 0);
  await assert.rejects(new Flux({ fetch: mockFetch([r402("20000")]) }).checkTrade(MINT), e => e instanceof FluxPaymentError && e.code === "payment_required" && /Price: \$0\.02/.test(e.message));
});

test("a refused payment throws payment_failed; a bad mint never calls", async () => {
  const f = mockFetch([r402("20000"), r402("20000")]);
  await assert.rejects(new Flux({ fetch: f, pay: async () => "x" }).checkTrade(MINT), e => e instanceof FluxPaymentError && e.code === "payment_failed");
  const g = mockFetch([ok()]);
  await assert.rejects(new Flux({ fetch: g }).checkTrade("not-a-mint"), e => e.code === "bad_request");
  assert.equal(g.calls.length, 0);
});

test("optionUsd prices USDC only", () => {
  assert.equal(optionUsd(option("20000")), 0.02);
  assert.equal(optionUsd({ ...option(), asset: "So11111111111111111111111111111111111111112" }), null);
  assert.equal(optionUsd({ ...option(), network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }), null); // devnet: never paid
  assert.throws(() => new Flux({ fetch: async () => ok(), maxUsdPerAnswer: Number.NaN }), /maxUsdPerAnswer/);
  assert.throws(() => new Flux({ fetch: async () => ok(), maxUsdPerAnswer: "1" }), /maxUsdPerAnswer/);
});

test("payWith: hands the x402 client only the checked option and base64-encodes its payload", async () => {
  const seen = [];
  const client = { createPaymentPayload: async req => { seen.push(req); return { x402Version: 2, accepted: req.accepts[0], payload: { transaction: "tx" } }; } };
  const req = { ...required("20000"), accepts: [option("20000"), option("90000")] };
  const header = await payWith(client)(req, req.accepts[0], "check_trade");
  assert.equal(seen[0].accepts.length, 1);
  assert.equal(seen[0].accepts[0].amount, "20000");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64").toString("utf8")).payload, { transaction: "tx" });
});
