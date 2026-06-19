import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, count } from "drizzle-orm";
import {
  db,
  aiTradingPlansTable,
  aiTradingSubscriptionsTable,
  aiTradingEarningsTable,
  coinsTable,
} from "@workspace/db";
import { ok, created, badRequest, notFound, forbidden, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";

const router = Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ */
/*  GET /ai-trading/plans                                               */
/* ------------------------------------------------------------------ */
router.get("/plans", async (_req, res) => {
  const rows = await db
    .select()
    .from(aiTradingPlansTable)
    .where(eq(aiTradingPlansTable.isActive, true))
    .orderBy(aiTradingPlansTable.minInvestment);
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  GET /ai-trading/plans/:id                                           */
/* ------------------------------------------------------------------ */
router.get("/plans/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(aiTradingPlansTable).where(eq(aiTradingPlansTable.id, id)).limit(1);
  if (!row) notFound("AI Trading Plan");
  ok(res, row);
});

/* ------------------------------------------------------------------ */
/*  POST /ai-trading/subscribe                                          */
/* ------------------------------------------------------------------ */
const subscribeSchema = z.object({
  planId: z.number().int().positive(),
  investedAmount: z.number().positive(),
  fundingCoinSymbol: z.string().toUpperCase().optional(),
});

router.post("/subscribe", validateBody(subscribeSchema), async (req, res) => {
  const { planId, investedAmount, fundingCoinSymbol } = req.body as z.infer<typeof subscribeSchema>;
  const userId = req.user!.id;

  const [plan] = await db.select().from(aiTradingPlansTable).where(eq(aiTradingPlansTable.id, planId)).limit(1);
  if (!plan) notFound("AI Trading Plan");
  if (!plan!.isActive) badRequest("Plan is not active", "PLAN_INACTIVE");

  if (investedAmount < Number(plan!.minInvestment)) badRequest(`Minimum investment is ${plan!.minInvestment}`);
  if (investedAmount > Number(plan!.maxInvestment)) badRequest(`Maximum investment is ${plan!.maxInvestment}`);

  let fundingCoinId: number | undefined;
  if (fundingCoinSymbol) {
    const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, fundingCoinSymbol)).limit(1);
    if (coin) fundingCoinId = coin.id;
  }

  const expiresAt = plan!.durationDays > 0
    ? new Date(Date.now() + plan!.durationDays * 24 * 60 * 60 * 1000)
    : undefined;

  const [subscription] = await db
    .insert(aiTradingSubscriptionsTable)
    .values({
      userId,
      planId,
      investedAmount: String(investedAmount),
      fundingCoinId,
      expiresAt,
    })
    .returning();

  created(res, subscription, "AI trading subscription created");
});

/* ------------------------------------------------------------------ */
/*  GET /ai-trading/subscriptions                                       */
/* ------------------------------------------------------------------ */
const subsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().optional(),
});

router.get("/subscriptions", validateQuery(subsQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof subsQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(aiTradingSubscriptionsTable.userId, userId),
    status ? eq(aiTradingSubscriptionsTable.status, status as "active" | "completed" | "cancelled") : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: aiTradingSubscriptionsTable.id,
        uid: aiTradingSubscriptionsTable.uid,
        investedAmount: aiTradingSubscriptionsTable.investedAmount,
        totalEarned: aiTradingSubscriptionsTable.totalEarned,
        status: aiTradingSubscriptionsTable.status,
        startedAt: aiTradingSubscriptionsTable.startedAt,
        expiresAt: aiTradingSubscriptionsTable.expiresAt,
        lastCreditedAt: aiTradingSubscriptionsTable.lastCreditedAt,
        plan: {
          id: aiTradingPlansTable.id,
          name: aiTradingPlansTable.name,
          dailyReturnPercent: aiTradingPlansTable.dailyReturnPercent,
          riskLevel: aiTradingPlansTable.riskLevel,
          durationDays: aiTradingPlansTable.durationDays,
        },
      })
      .from(aiTradingSubscriptionsTable)
      .innerJoin(aiTradingPlansTable, eq(aiTradingSubscriptionsTable.planId, aiTradingPlansTable.id))
      .where(where)
      .orderBy(desc(aiTradingSubscriptionsTable.startedAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(aiTradingSubscriptionsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  DELETE /ai-trading/subscriptions/:uid  — cancel subscription        */
/* ------------------------------------------------------------------ */
router.delete("/subscriptions/:uid", async (req, res) => {
  const uid = req.params["uid"]!;
  const [sub] = await db
    .select()
    .from(aiTradingSubscriptionsTable)
    .where(eq(aiTradingSubscriptionsTable.uid, uid))
    .limit(1);

  if (!sub) notFound("Subscription");
  if (sub!.userId !== req.user!.id) forbidden("Not your subscription");
  if (sub!.status !== "active") badRequest("Subscription is not active", "SUB_NOT_ACTIVE");

  await db
    .update(aiTradingSubscriptionsTable)
    .set({ status: "cancelled" })
    .where(eq(aiTradingSubscriptionsTable.id, sub!.id));

  ok(res, null, "Subscription cancelled");
});

/* ------------------------------------------------------------------ */
/*  GET /ai-trading/earnings                                            */
/* ------------------------------------------------------------------ */
const earningsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  subscriptionId: z.coerce.number().int().optional(),
});

router.get("/earnings", validateQuery(earningsQuery), async (req, res) => {
  const { page, limit, subscriptionId } = req.query as unknown as z.infer<typeof earningsQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(aiTradingEarningsTable.userId, userId),
    subscriptionId ? eq(aiTradingEarningsTable.subscriptionId, subscriptionId) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(aiTradingEarningsTable).where(where).orderBy(desc(aiTradingEarningsTable.creditedAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(aiTradingEarningsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

export default router;
