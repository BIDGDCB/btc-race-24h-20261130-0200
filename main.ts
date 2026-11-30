// btc-race-24h-20261130-0200: a 30-minute momentum rider for cbBTC/USDC.
//
// Idea: on 1-minute bars the pool price barely moves most minutes (many bars
// are flat), but when it starts moving it tends to keep moving for a while.
// This bot rides those drifts and steps aside as soon as the drift dies:
//
//   - Flat: when the close is more than 40 bps above the close 30 bars ago,
//     buy with all available cash (one open position, long only).
//   - Holding: when the close has fallen back to less than 10 bps above the
//     close 30 bars ago, sell the whole position.
//   - Holding: also sell if the position is worth 80 bps or less of what it
//     cost (a hard stop, so a sudden drop cannot run away with the account).
//
// A full round trip costs roughly 26 bps in fees, slippage and pool impact,
// so the 40 bps entry bar only fires on moves big enough to pay for the
// trip. The 30-bar lookback is measured in bars seen, not wall time, so a
// minute with no bar for the symbol simply adds nothing to the window.
//
// The bot speaks agent-fun/bars-replay/v1 directly (newline-delimited JSON
// on stdin/stdout) with no dependencies: hello once, one reply per batch
// echoing its seq, then done. All arithmetic on prices and amounts is
// BigInt integer math, so two runs on the same bars give the same orders
// byte for byte. It never reads the clock, the environment or any file.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- tuning

/** Bars of history the trailing return is measured over. */
const LOOKBACK_BARS = 30;
/** Enter (flat only) when the trailing return exceeds this, in bps. */
const ENTER_BPS = 40;
/** Exit (holding only) when the trailing return falls below this, in bps. */
const EXIT_BPS = -10;
/**
 * Hard stop: exit when the position is worth this many bps (of 10,000)
 * or less of its cost. 9920 = 80 bps under cost.
 */
const STOP_NUM = 9920n;
const STOP_DEN = 10000n;
/** Slippage cap on every order, in bps past the latest close. */
const MAX_SLIPPAGE_BPS = 150;

const SYMBOL = 'CBBTC';

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---------------------------------------------------------------- state

/** Closes seen so far per symbol, oldest first (capped at LOOKBACK_BARS + 1). */
const closes = new Map<string, bigint[]>();
/** Scale bookkeeping per symbol, from hello. */
const scales = new Map<string, { priceScale: number; qtyScale: number }>();

let hello: Hello | null = null;
let orderSeq = 0;

function nextClientId(): string {
  orderSeq += 1;
  return `m${orderSeq}`;
}

/** Push a close, keeping only the window the trailing return needs. */
function pushClose(symbol: string, close: bigint): void {
  let list = closes.get(symbol);
  if (list === undefined) {
    list = [];
    closes.set(symbol, list);
  }
  list.push(close);
  if (list.length > LOOKBACK_BARS + 1) list.splice(0, list.length - LOOKBACK_BARS - 1);
}

/**
 * Trailing return over LOOKBACK_BARS bars, in bps, truncated toward zero,
 * or null until enough closes have been seen.
 */
function trailingReturnBps(symbol: string): bigint | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length <= LOOKBACK_BARS) return null;
  const now = list[list.length - 1]!;
  const then = list[list.length - 1 - LOOKBACK_BARS]!;
  if (then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

/** What `qty` of the symbol is worth at `price`, in quote units. */
function valueAt(symbol: string, qty: bigint, price: bigint): bigint {
  const s = scales.get(symbol);
  if (s === undefined || hello === null) return 0n;
  const quoteScale = BigInt(hello.capital.quote_scale);
  return (qty * price * 10n ** quoteScale) / 10n ** BigInt(s.qtyScale + s.priceScale);
}

// ---------------------------------------------------------------- decisions

function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const warmupBars = hello.warmup_bars ?? 0;
  const orders: Order[] = [];
  if (batch.seq < warmupBars) return orders; // warm-up: watch, never trade

  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);

  // Fresh symbols are the ones this batch carried a bar for.
  const fresh = new Set<string>();
  for (const bar of batch.bars) {
    fresh.add(bar.symbol);
    pushClose(bar.symbol, BigInt(bar.c));
  }

  for (const sym of hello.symbols) {
    const symbol = sym.symbol;
    // This bot is built for CBBTC only; ignore any other symbol the
    // hello might list so a stray bar can never open a position in it.
    if (symbol !== SYMBOL) continue;
    if (!fresh.has(symbol)) continue;
    const ret = trailingReturnBps(symbol);
    if (ret === null) continue;
    const pos = held.get(symbol);
    const latest = closes.get(symbol)![closes.get(symbol)!.length - 1]!;

    if (pos === undefined) {
      // Flat: enter only on a real drift, with everything we have.
      if (ret > BigInt(ENTER_BPS)) {
        const byWeight = (BigInt(hello.caps.max_weight_bps) * equity) / 10000n;
        let spend = cash < byWeight ? cash : byWeight;
        if (spend < minNotional) continue;
        // Keep the spend a whole number of quote units; cash already is.
        orders.push({
          side: 'buy',
          client_id: nextClientId(),
          symbol,
          notional_quote_units: spend.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      continue;
    }

    // Holding: exit when the drift dies, or on the hard stop.
    const qty = BigInt(pos.qty);
    const cost = BigInt(pos.cost_quote_units);
    const value = valueAt(symbol, qty, latest);
    const driftDead = ret < BigInt(EXIT_BPS);
    const stoppedOut = cost > 0n && value * STOP_DEN <= cost * STOP_NUM;
    if (driftDead || stoppedOut) {
      orders.push({
        side: 'sell',
        client_id: nextClientId(),
        symbol,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------- the line loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      hello = msg;
      for (const s of msg.symbols) {
        scales.set(s.symbol, { priceScale: s.price_scale, qtyScale: s.qty_scale });
      }
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
