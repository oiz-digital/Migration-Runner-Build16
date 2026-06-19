import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, count } from "drizzle-orm";
import { db, ordersTable, tradesTable, pairsTable, walletsTable, coinsTable } from "@workspace/db";
import { ok, created, badRequest, notFound, forbidden, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";

const router = Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ */
/*  POST /trade/orders  — place order                                   */
/* ------------------------------------------------------------------ */
const placeOrderSchema = z.object({
  symbol: z.string().toUpperCase(),
  side: z.enum(["buy", "sell"]),
  type: z.enum(["limit", "market", "stop_limit"]),
  qty: z.number().positive(),
  price: z.number().positive().optional(),
  stopPrice: z.number().positive().optional(),
});

router.post("/orders", validateBody(placeOrderSchema), async (req, res) => {
  const { symbol, side, type, qty, price, stopPrice } = req.body as z.infer<typeof placeOrderSchema>;
  const userId = req.user!.id;

  if (type === "limit" && !price) badRequest("Price is required for limit orders");
  if (type === "stop_limit" && (!price || !stopPrice)) badRequest("Price and stopPrice required for stop_limit orders");

  const [pair] = await db.select().from(pairsTable).where(eq(pairsTable.symbol, symbol)).limit(1);
  if (!pair) notFound("Pair");
  if (!pair!.tradingEnabled || pair!.status !== "active") badRequest("Trading is disabled for this pair", "TRADING_DISABLED");
  if (qty < Number(pair!.minQty)) badRequest(`Minimum quantity is ${pair!.minQty}`);
  if (Number(pair!.maxQty) > 0 && qty > Number(pair!.maxQty)) badRequest(`Maximum quantity is ${pair!.maxQty}`);
  if (price && type !== "market") {
    const notional = qty * price;
    if (Number(pair!.minNotional) > 0 && notional < Number(pair!.minNotional))
      badRequest(`Minimum order value is ${pair!.minNotional}`);
  }

  const [order] = await db
    .insert(ordersTable)
    .values({
      userId,
      pairId: pair!.id,
      side,
      type,
      qty: String(qty),
      price: String(price ?? 0),
      stopPrice: stopPrice ? String(stopPrice) : undefined,
      status: "open",
    })
    .returning();

  created(res, order, "Order placed");
});

/* ------------------------------------------------------------------ */
/*  DELETE /trade/orders/:uid  — cancel order                           */
/* ------------------------------------------------------------------ */
router.delete("/orders/:uid", async (req, res) => {
  const uid = req.params["uid"]!;
  const [order] = await db.select().from(ordersTable).where(eq(ordersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.userId !== req.user!.id) forbidden("Not your order");
  if (order!.status !== "open") badRequest("Order is not open", "ORDER_NOT_CANCELLABLE");

  await db.update(ordersTable).set({ status: "cancelled" }).where(eq(ordersTable.id, order!.id));
  ok(res, null, "Order cancelled");
});

/* ------------------------------------------------------------------ */
/*  GET /trade/orders/open                                              */
/* ------------------------------------------------------------------ */
const openOrdersQuery = z.object({
  symbol: z.string().optional(),
});

router.get("/orders/open", validateQuery(openOrdersQuery), async (req, res) => {
  const { symbol } = req.query as unknown as z.infer<typeof openOrdersQuery>;
  const userId = req.user!.id;

  let pairId: number | undefined;
  if (symbol) {
    const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol.toUpperCase())).limit(1);
    if (!pair) return ok(res, []);
    pairId = pair.id;
  }

  const conditions = [
    eq(ordersTable.userId, userId),
    eq(ordersTable.status, "open"),
    pairId ? eq(ordersTable.pairId, pairId) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const rows = await db
    .select()
    .from(ordersTable)
    .where(and(...conditions))
    .orderBy(desc(ordersTable.createdAt));

  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  GET /trade/orders  — order history                                  */
/* ------------------------------------------------------------------ */
const ordersHistoryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  symbol: z.string().optional(),
  side: z.enum(["buy", "sell"]).optional(),
  status: z.string().optional(),
});

router.get("/orders", validateQuery(ordersHistoryQuery), async (req, res) => {
  const { page, limit, symbol, side, status } = req.query as unknown as z.infer<typeof ordersHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  let pairId: number | undefined;
  if (symbol) {
    const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol.toUpperCase())).limit(1);
    if (pair) pairId = pair.id;
  }

  const conditions = [
    eq(ordersTable.userId, userId),
    pairId ? eq(ordersTable.pairId, pairId) : undefined,
    side ? eq(ordersTable.side, side) : undefined,
    status ? eq(ordersTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);

  const [rows, [totalRow]] = await Promise.all([
    db.select().from(ordersTable).where(where).orderBy(desc(ordersTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(ordersTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /trade/trades  — trade history                                  */
/* ------------------------------------------------------------------ */
const tradesHistoryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  symbol: z.string().optional(),
  side: z.enum(["buy", "sell"]).optional(),
});

router.get("/trades", validateQuery(tradesHistoryQuery), async (req, res) => {
  const { page, limit, symbol, side } = req.query as unknown as z.infer<typeof tradesHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  let pairId: number | undefined;
  if (symbol) {
    const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol.toUpperCase())).limit(1);
    if (pair) pairId = pair.id;
  }

  const conditions = [
    eq(tradesTable.userId, userId),
    pairId ? eq(tradesTable.pairId, pairId) : undefined,
    side ? eq(tradesTable.side, side) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);

  const [rows, [totalRow]] = await Promise.all([
    db.select().from(tradesTable).where(where).orderBy(desc(tradesTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(tradesTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

export default router;
