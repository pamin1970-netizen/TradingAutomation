import { describe, expect, test } from "bun:test";
import { checkGuardrails, notionalUsd, maximumLossUsd, type Limits } from "./guardrails";
import { consumePreview, createPreview } from "./approvals";
import type { ParsedOrder } from "./types";

const limits: Limits = { maxContracts: 10, maxOrderValue: 500, dailyCap: 2000, allowlist: new Set(["SPY"]) };
const order = (price: number, qty = 1, underlying = "SPY"): ParsedOrder => ({
  legs: [{ underlying, expiration: "2026-12-18", strike: 500, optionType: "CALL", side: "BUY", effect: "OPEN", quantity: qty }],
  price,
  priceEffect: "DEBIT",
  timeInForce: "Day",
});

describe("guardrails", () => {
  test("notional = price x 100 x max qty", () => {
    expect(notionalUsd(order(1.25, 2))).toBe(250);
  });
  test("blocks order over max value, not allowlisted, or over daily cap", () => {
    expect(checkGuardrails(order(6), limits, 0).length).toBeGreaterThan(0);
    expect(checkGuardrails(order(1, 1, "TSLA"), limits, 0).join()).toContain("allowlist");
    expect(checkGuardrails(order(4), limits, 1900).join()).toContain("Daily cap");
  });
  test("allows a valid order", () => {
    expect(checkGuardrails(order(1.25), limits, 0)).toEqual([]);
  });
});

describe("approvals", () => {
  test("single use", () => {
    const p = createPreview("tastytrade", order(1));
    expect(consumePreview(p.id, "tastytrade").ok).toBe(true);
    expect(consumePreview(p.id, "tastytrade").ok).toBe(false);
  });
  test("expires after 60s", () => {
    const p = createPreview("tastytrade", order(1), 0);
    expect(consumePreview(p.id, "tastytrade", 60_001).ok).toBe(false);
  });
  test("bound to broker", () => {
    const p = createPreview("tastytrade", order(1));
    expect(consumePreview(p.id, "robinhood").ok).toBe(false);
  });
});


describe("conservative expiry risk", () => {
  const leg = (strike: number, side: "BUY" | "SELL", optionType: "CALL" | "PUT", quantity = 1): ParsedOrder["legs"][number] =>
    ({ underlying: "SPY", expiration: "2026-12-18", strike, side, optionType, quantity, effect: "OPEN" });
  const spread = (legs: ParsedOrder["legs"], price = 2, priceEffect: "DEBIT" | "CREDIT" = "CREDIT"): ParsedOrder =>
    ({ legs, price, priceEffect, timeInForce: "Day" });
  test("25-wide credit spread cannot pass a $500 risk cap", () => {
    const o = spread([leg(500,"SELL","PUT"),leg(475,"BUY","PUT")]);
    expect(maximumLossUsd(o)).toBe(2500);
    expect(checkGuardrails(o,limits,0).length).toBeGreaterThan(0);
  });
  test("debit vertical caps expiry loss at debit", () => {
    expect(maximumLossUsd(spread([leg(500,"BUY","CALL"),leg(505,"SELL","CALL")],2,"DEBIT"))).toBe(200);
  });
  test("long butterfly with 1:2:1 legs includes conservative debit", () => {
    expect(maximumLossUsd(spread([leg(495,"BUY","CALL"),leg(500,"SELL","CALL",2),leg(505,"BUY","CALL")],1,"DEBIT"))).toBe(200);
  });
  test("iron condor uses larger wing rather than collected premium", () => {
    expect(maximumLossUsd(spread([leg(490,"BUY","PUT"),leg(495,"SELL","PUT"),leg(505,"SELL","CALL"),leg(515,"BUY","CALL")]))).toBe(1000);
  });
  test("uncovered call and short call ratio are rejected", () => {
    for (const legs of [[leg(500,"SELL","CALL")],[leg(495,"BUY","CALL"),leg(500,"SELL","CALL",2)]]) {
      expect(maximumLossUsd(spread(legs))).toBe(Infinity);
      expect(checkGuardrails(spread(legs),limits,0).length).toBeGreaterThan(0);
    }
  });
  test("short put includes full strike exposure, not premium", () => {
    expect(maximumLossUsd(spread([leg(500,"SELL","PUT")]))).toBe(50000);
  });
  test("mixed expirations and closing legs fail closed", () => {
    expect(maximumLossUsd(spread([leg(500,"SELL","PUT"),{...leg(495,"BUY","PUT"),expiration:"2026-12-21"}]))).toBe(Infinity);
    expect(maximumLossUsd(spread([{...leg(500,"BUY","CALL"),effect:"CLOSE"}]))).toBe(Infinity);
  });
  test("daily cap checks conservative loss", () => {
    expect(checkGuardrails(spread([leg(500,"SELL","PUT"),leg(495,"BUY","PUT")]),limits,1600).join()).toContain("Daily cap");
  });
  test("nonfinite prices fail closed", () => {
    expect(maximumLossUsd(order(Infinity))).toBe(Infinity);
  });
});
