import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, ilike, desc, asc, gte, lte, sql, count } from "drizzle-orm";
import {
  db,
  coinsTable,
  networksTable,
  pairsTable,
  ordersTable,
  tradesTable,
} from "@workspace/db";
import { ok, notFound, badRequest, paginated } from "../../lib/response";
import { validateQuery } from "../../middlewares/validate";

const router = Router();

/* ------------------------------------------------------------------ */
/*  GET /market/coins                                                   */
/* ------------------------------------------------------------------ */
const coinsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().optional(),
  type: z.string().optional(),
  status: z.string().default("active"),
});

router.get("/coins", validateQuery(coinsQuerySchema), async (req, res) => {
  const { page, limit, search, type, status } = req.query as unknown as z.infer<typeof coinsQuerySchema>;
  const offset = (page - 1) * limit;

  const conditions = [
    status ? eq(coinsTable.status, status) : undefined,
    type ? eq(coinsTable.type, type) : undefined,
    search ? ilike(coinsTable.symbol, `%${search}%`) : undefined,
  ].filter(Boolean);

  const where = conditions.length > 0 ? and(...(conditions as Parameters<typeof and>)) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    db.select().from(coinsTable).where(where).orderBy(coinsTable.marketCapRank, coinsTable.symbol).limit(limit).offset(offset),
    db.select({ total: count() }).from(coinsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /market/coins/:symbol                                           */
/* ------------------------------------------------------------------ */
router.get("/coins/:symbol", async (req, res) => {
  const symbol = req.params["symbol"]!.toUpperCase();
  const [coin] = await db.select().from(coinsTable).where(eq(coinsTable.symbol, symbol)).limit(1);
  if (!coin) notFound("Coin");

  const networks = await db.select().from(networksTable).where(and(
    eq(networksTable.coinId, coin!.id),
    eq(networksTable.status, "active"),
  ));

  ok(res, { ...coin, networks });
});

/* ------------------------------------------------------------------ */
/*  GET /market/pairs                                                   */
/* ------------------------------------------------------------------ */
const pairsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  search: z.string().optional(),
  quoteSymbol: z.string().optional(),
  futures: z.coerce.boolean().optional(),
  status: z.string().default("active"),
});

router.get("/pairs", validateQuery(pairsQuerySchema), async (req, res) => {
  const { page, limit, search, quoteSymbol, futures, status } = req.query as unknown as z.infer<typeof pairsQuerySchema>;
  const offset = (page - 1) * limit;

  const baseQ = db
    .select({
      id: pairsTable.id,
      symbol: pairsTable.symbol,
      baseCoinId: pairsTable.baseCoinId,
      quoteCoinId: pairsTable.quoteCoinId,
      lastPrice: pairsTable.lastPrice,
      change24h: pairsTable.change24h,
      high24h: pairsTable.high24h,
      low24h: pairsTable.low24h,
      volume24h: pairsTable.volume24h,
      quoteVolume24h: pairsTable.quoteVolume24h,
      trades24h: pairsTable.trades24h,
      pricePrecision: pairsTable.pricePrecision,
      qtyPrecision: pairsTable.qtyPrecision,
      minQty: pairsTable.minQty,
      maxQty: pairsTable.maxQty,
      minNotional: pairsTable.minNotional,
      takerFee: pairsTable.takerFee,
      makerFee: pairsTable.makerFee,
      tradingEnabled: pairsTable.tradingEnabled,
      futuresEnabled: pairsTable.futuresEnabled,
      status: pairsTable.status,
      maxLeverage: pairsTable.maxLeverage,
    })
    .from(pairsTable);

  const conditions = [
    status ? eq(pairsTable.status, status) : undefined,
    search ? ilike(pairsTable.symbol, `%${search}%`) : undefined,
    futures !== undefined ? eq(pairsTable.futuresEnabled, futures) : undefined,
  ].filter(Boolean);

  const where = conditions.length > 0 ? and(...(conditions as Parameters<typeof and>)) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    baseQ.where(where).orderBy(desc(pairsTable.quoteVolume24h)).limit(limit).offset(offset),
    db.select({ total: count() }).from(pairsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /market/pairs/:symbol                                           */
/* ------------------------------------------------------------------ */
router.get("/pairs/:symbol", async (req, res) => {
  const symbol = req.params["symbol"]!.toUpperCase();
  const [pair] = await db.select().from(pairsTable).where(eq(pairsTable.symbol, symbol)).limit(1);
  if (!pair) notFound("Pair");
  ok(res, pair);
});

/* ------------------------------------------------------------------ */
/*  GET /market/ticker                                                  */
/* ------------------------------------------------------------------ */
router.get("/ticker", async (_req, res) => {
  const rows = await db
    .select({
      symbol: pairsTable.symbol,
      lastPrice: pairsTable.lastPrice,
      change24h: pairsTable.change24h,
      high24h: pairsTable.high24h,
      low24h: pairsTable.low24h,
      volume24h: pairsTable.volume24h,
      quoteVolume24h: pairsTable.quoteVolume24h,
      trades24h: pairsTable.trades24h,
    })
    .from(pairsTable)
    .where(eq(pairsTable.status, "active"))
    .orderBy(desc(pairsTable.quoteVolume24h));

  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  GET /market/ticker/:symbol                                          */
/* ------------------------------------------------------------------ */
router.get("/ticker/:symbol", async (req, res) => {
  const symbol = req.params["symbol"]!.toUpperCase();
  const [pair] = await db
    .select({
      symbol: pairsTable.symbol,
      lastPrice: pairsTable.lastPrice,
      change24h: pairsTable.change24h,
      high24h: pairsTable.high24h,
      low24h: pairsTable.low24h,
      volume24h: pairsTable.volume24h,
      quoteVolume24h: pairsTable.quoteVolume24h,
      trades24h: pairsTable.trades24h,
    })
    .from(pairsTable)
    .where(eq(pairsTable.symbol, symbol))
    .limit(1);

  if (!pair) notFound("Pair");
  ok(res, pair);
});

/* ------------------------------------------------------------------ */
/*  GET /market/candles/:symbol                                         */
/*  Generates OHLCV bars from the trades table                          */
/* ------------------------------------------------------------------ */
const candlesQuerySchema = z.object({
  interval: z.enum(["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"]).default("1h"),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
  startTime: z.coerce.number().optional(),
  endTime: z.coerce.number().optional(),
});

const INTERVAL_SECONDS: Record<string, number> = {
  "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800,
};

router.get("/candles/:symbol", validateQuery(candlesQuerySchema), async (req, res) => {
  const symbol = String(req.params["symbol"]).toUpperCase();
  const { interval, limit, startTime, endTime } = req.query as unknown as z.infer<typeof candlesQuerySchema>;

  const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol)).limit(1);
  if (!pair) notFound("Pair");

  const secs = INTERVAL_SECONDS[interval]!;
  const endTs = endTime ? new Date(endTime) : new Date();
  const startTs = startTime ? new Date(startTime) : new Date(endTs.getTime() - secs * limit * 1000);

  const result = await db.execute(sql`
    SELECT
      FLOOR(EXTRACT(EPOCH FROM created_at) / ${secs}) * ${secs} AS ts,
      MIN(price::numeric)   AS low,
      MAX(price::numeric)   AS high,
      (array_agg(price::numeric ORDER BY created_at ASC))[1]  AS open,
      (array_agg(price::numeric ORDER BY created_at DESC))[1] AS close,
      SUM(qty::numeric)     AS volume
    FROM trades
    WHERE pair_id = ${pair!.id}
      AND created_at >= ${startTs}
      AND created_at <= ${endTs}
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT ${limit}
  `);

  const candles = ((result as unknown as { rows: unknown[] }).rows as { ts: string; low: string; high: string; open: string; close: string; volume: string }[])
    .map((r) => ({
      time: Number(r.ts) * 1000,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
    }))
    .reverse();

  ok(res, candles);
});

/* ------------------------------------------------------------------ */
/*  GET /market/trades/:symbol  — recent public trades                  */
/* ------------------------------------------------------------------ */
const recentTradesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
});

router.get("/trades/:symbol", validateQuery(recentTradesQuerySchema), async (req, res) => {
  const symbol = String(req.params["symbol"]).toUpperCase();
  const { limit } = req.query as unknown as z.infer<typeof recentTradesQuerySchema>;

  const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol)).limit(1);
  if (!pair) notFound("Pair");

  const rows = await db
    .select({
      uid: tradesTable.uid,
      side: tradesTable.side,
      price: tradesTable.price,
      qty: tradesTable.qty,
      createdAt: tradesTable.createdAt,
    })
    .from(tradesTable)
    .where(and(eq(tradesTable.pairId, pair!.id), eq(tradesTable.isTaker, 1)))
    .orderBy(desc(tradesTable.createdAt))
    .limit(limit);

  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  GET /market/orderbook/:symbol  — synthetic from open orders         */
/* ------------------------------------------------------------------ */
const orderbookQuerySchema = z.object({
  depth: z.coerce.number().int().min(5).max(100).default(20),
});

router.get("/orderbook/:symbol", validateQuery(orderbookQuerySchema), async (req, res) => {
  const symbol = String(req.params["symbol"]).toUpperCase();
  const { depth } = req.query as unknown as z.infer<typeof orderbookQuerySchema>;

  const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol)).limit(1);
  if (!pair) notFound("Pair");

  const [bids, asks] = await Promise.all([
    db.execute(sql`
      SELECT price::numeric, SUM(qty::numeric - filled_qty::numeric) AS qty
      FROM orders
      WHERE pair_id = ${pair!.id} AND side = 'buy' AND status = 'open' AND type = 'limit'
      GROUP BY price ORDER BY price DESC LIMIT ${depth}
    `),
    db.execute(sql`
      SELECT price::numeric, SUM(qty::numeric - filled_qty::numeric) AS qty
      FROM orders
      WHERE pair_id = ${pair!.id} AND side = 'sell' AND status = 'open' AND type = 'limit'
      GROUP BY price ORDER BY price ASC LIMIT ${depth}
    `),
  ]);

  type PriceRow = { price: string; qty: string };
  ok(res, {
    bids: ((bids as unknown as { rows: PriceRow[] }).rows).map((r) => [r.price, r.qty]),
    asks: ((asks as unknown as { rows: PriceRow[] }).rows).map((r) => [r.price, r.qty]),
  });
});

export default router;
