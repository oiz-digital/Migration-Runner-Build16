import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, count } from "drizzle-orm";
import { db, earnProductsTable, earnPositionsTable, coinsTable } from "@workspace/db";
import { ok, created, badRequest, notFound, forbidden, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";

const router = Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ */
/*  GET /earn/products                                                  */
/* ------------------------------------------------------------------ */
const productsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  type: z.string().optional(),
  coinSymbol: z.string().optional(),
  status: z.string().default("active"),
});

router.get("/products", validateQuery(productsQuery), async (req, res) => {
  const { page, limit, type, coinSymbol, status } = req.query as unknown as z.infer<typeof productsQuery>;
  const offset = (page - 1) * limit;

  let coinId: number | undefined;
  if (coinSymbol) {
    const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, coinSymbol.toUpperCase())).limit(1);
    if (coin) coinId = coin.id;
  }

  const conditions = [
    eq(earnProductsTable.status, status),
    type ? eq(earnProductsTable.type, type) : undefined,
    coinId ? eq(earnProductsTable.coinId, coinId) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: earnProductsTable.id,
        name: earnProductsTable.name,
        description: earnProductsTable.description,
        type: earnProductsTable.type,
        durationDays: earnProductsTable.durationDays,
        apy: earnProductsTable.apy,
        minAmount: earnProductsTable.minAmount,
        maxAmount: earnProductsTable.maxAmount,
        totalCap: earnProductsTable.totalCap,
        currentSubscribed: earnProductsTable.currentSubscribed,
        payoutInterval: earnProductsTable.payoutInterval,
        compounding: earnProductsTable.compounding,
        earlyRedemption: earnProductsTable.earlyRedemption,
        earlyRedemptionPenaltyPct: earnProductsTable.earlyRedemptionPenaltyPct,
        minVipTier: earnProductsTable.minVipTier,
        featured: earnProductsTable.featured,
        status: earnProductsTable.status,
        saleStartAt: earnProductsTable.saleStartAt,
        saleEndAt: earnProductsTable.saleEndAt,
        coin: {
          id: coinsTable.id,
          symbol: coinsTable.symbol,
          name: coinsTable.name,
          logoUrl: coinsTable.logoUrl,
        },
      })
      .from(earnProductsTable)
      .innerJoin(coinsTable, eq(earnProductsTable.coinId, coinsTable.id))
      .where(where)
      .orderBy(earnProductsTable.featured, earnProductsTable.displayOrder)
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(earnProductsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /earn/products/:id                                              */
/* ------------------------------------------------------------------ */
router.get("/products/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db
    .select()
    .from(earnProductsTable)
    .where(eq(earnProductsTable.id, id))
    .limit(1);
  if (!row) notFound("Earn product");
  ok(res, row);
});

/* ------------------------------------------------------------------ */
/*  POST /earn/subscribe                                                */
/* ------------------------------------------------------------------ */
const subscribeSchema = z.object({
  productId: z.number().int().positive(),
  amount: z.number().positive(),
  autoMaturity: z.boolean().default(false),
});

router.post("/subscribe", validateBody(subscribeSchema), async (req, res) => {
  const { productId, amount, autoMaturity } = req.body as z.infer<typeof subscribeSchema>;
  const userId = req.user!.id;

  const [product] = await db.select().from(earnProductsTable).where(eq(earnProductsTable.id, productId)).limit(1);
  if (!product) notFound("Earn product");
  if (product!.status !== "active") badRequest("Product is not available for subscription", "PRODUCT_UNAVAILABLE");

  if (amount < Number(product!.minAmount)) badRequest(`Minimum subscription is ${product!.minAmount}`);
  if (Number(product!.maxAmount) > 0 && amount > Number(product!.maxAmount)) badRequest(`Maximum subscription is ${product!.maxAmount}`);

  if (req.user!.vipTier < product!.minVipTier) badRequest(`VIP tier ${product!.minVipTier}+ required for this product`, "VIP_REQUIRED");

  const maturedAt = product!.durationDays > 0
    ? new Date(Date.now() + product!.durationDays * 24 * 60 * 60 * 1000)
    : null;

  const [position] = await db
    .insert(earnPositionsTable)
    .values({ userId, productId, amount: String(amount), autoMaturity, maturedAt: maturedAt ?? undefined })
    .returning();

  created(res, position, "Successfully subscribed to earn product");
});

/* ------------------------------------------------------------------ */
/*  GET /earn/positions                                                 */
/* ------------------------------------------------------------------ */
const positionsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().default("active"),
});

router.get("/positions", validateQuery(positionsQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof positionsQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(earnPositionsTable.userId, userId),
    status !== "all" ? eq(earnPositionsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: earnPositionsTable.id,
        uid: earnPositionsTable.uid,
        amount: earnPositionsTable.amount,
        totalEarned: earnPositionsTable.totalEarned,
        autoMaturity: earnPositionsTable.autoMaturity,
        status: earnPositionsTable.status,
        startedAt: earnPositionsTable.startedAt,
        maturedAt: earnPositionsTable.maturedAt,
        closedAt: earnPositionsTable.closedAt,
        product: {
          id: earnProductsTable.id,
          name: earnProductsTable.name,
          type: earnProductsTable.type,
          apy: earnProductsTable.apy,
          durationDays: earnProductsTable.durationDays,
          earlyRedemption: earnProductsTable.earlyRedemption,
          earlyRedemptionPenaltyPct: earnProductsTable.earlyRedemptionPenaltyPct,
        },
        coin: {
          symbol: coinsTable.symbol,
          name: coinsTable.name,
          logoUrl: coinsTable.logoUrl,
        },
      })
      .from(earnPositionsTable)
      .innerJoin(earnProductsTable, eq(earnPositionsTable.productId, earnProductsTable.id))
      .innerJoin(coinsTable, eq(earnProductsTable.coinId, coinsTable.id))
      .where(where)
      .orderBy(desc(earnPositionsTable.startedAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(earnPositionsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  POST /earn/positions/:uid/redeem                                    */
/* ------------------------------------------------------------------ */
router.post("/positions/:uid/redeem", async (req, res) => {
  const uid = req.params["uid"]!;
  const [position] = await db
    .select()
    .from(earnPositionsTable)
    .where(eq(earnPositionsTable.uid, uid))
    .limit(1);

  if (!position) notFound("Position");
  if (position!.userId !== req.user!.id) forbidden("Not your position");
  if (position!.status !== "active") badRequest("Position is not active", "POSITION_NOT_ACTIVE");

  const [product] = await db.select().from(earnProductsTable).where(eq(earnProductsTable.id, position!.productId)).limit(1);
  if (!product!.earlyRedemption) badRequest("Early redemption is not allowed for this product", "EARLY_REDEMPTION_DISABLED");

  await db.update(earnPositionsTable).set({ status: "closed", closedAt: new Date() }).where(eq(earnPositionsTable.id, position!.id));
  ok(res, null, "Position redeemed successfully");
});

export default router;
