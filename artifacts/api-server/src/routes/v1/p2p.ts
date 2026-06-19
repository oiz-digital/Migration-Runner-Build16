import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, count, sql } from "drizzle-orm";
import {
  db,
  p2pOffersTable,
  p2pOrdersTable,
  p2pPaymentMethodsTable,
  p2pDisputesTable,
  coinsTable,
  usersTable,
} from "@workspace/db";
import { ok, created, badRequest, notFound, forbidden, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";
import { optionalAuth } from "../../middlewares/auth";

const router = Router();

/* ------------------------------------------------------------------ */
/*  GET /p2p/offers  — public offer list                                */
/* ------------------------------------------------------------------ */
const offersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  side: z.enum(["buy", "sell"]).optional(),
  coinSymbol: z.string().optional(),
  paymentMethod: z.string().optional(),
  fiatMin: z.coerce.number().optional(),
  fiatMax: z.coerce.number().optional(),
});

router.get("/offers", optionalAuth, validateQuery(offersQuery), async (req, res) => {
  const { page, limit, side, coinSymbol, paymentMethod, fiatMin, fiatMax } = req.query as unknown as z.infer<typeof offersQuery>;
  const offset = (page - 1) * limit;

  let coinId: number | undefined;
  if (coinSymbol) {
    const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, coinSymbol.toUpperCase())).limit(1);
    if (coin) coinId = coin.id;
  }

  const conditions = [
    eq(p2pOffersTable.status, "online"),
    side ? eq(p2pOffersTable.side, side) : undefined,
    coinId ? eq(p2pOffersTable.coinId, coinId) : undefined,
    fiatMin ? sql`${p2pOffersTable.maxFiat} >= ${fiatMin}` : undefined,
    fiatMax ? sql`${p2pOffersTable.minFiat} <= ${fiatMax}` : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        uid: p2pOffersTable.uid,
        side: p2pOffersTable.side,
        price: p2pOffersTable.price,
        availableQty: p2pOffersTable.availableQty,
        minFiat: p2pOffersTable.minFiat,
        maxFiat: p2pOffersTable.maxFiat,
        paymentMethods: p2pOffersTable.paymentMethods,
        payWindowMins: p2pOffersTable.payWindowMins,
        terms: p2pOffersTable.terms,
        minKycLevel: p2pOffersTable.minKycLevel,
        minTrades: p2pOffersTable.minTrades,
        coin: { symbol: coinsTable.symbol, name: coinsTable.name, logoUrl: coinsTable.logoUrl },
        merchant: {
          uid: usersTable.uid,
          name: usersTable.name,
          kycLevel: usersTable.kycLevel,
        },
      })
      .from(p2pOffersTable)
      .innerJoin(coinsTable, eq(p2pOffersTable.coinId, coinsTable.id))
      .innerJoin(usersTable, eq(p2pOffersTable.userId, usersTable.id))
      .where(where)
      .orderBy(side === "buy" ? desc(p2pOffersTable.price) : p2pOffersTable.price)
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(p2pOffersTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /p2p/offers/:uid                                                */
/* ------------------------------------------------------------------ */
router.get("/offers/:uid", async (req, res) => {
  const uid = String(req.params["uid"]);
  const [row] = await db
    .select({
      id: p2pOffersTable.id,
      uid: p2pOffersTable.uid,
      side: p2pOffersTable.side,
      price: p2pOffersTable.price,
      totalQty: p2pOffersTable.totalQty,
      availableQty: p2pOffersTable.availableQty,
      minFiat: p2pOffersTable.minFiat,
      maxFiat: p2pOffersTable.maxFiat,
      paymentMethods: p2pOffersTable.paymentMethods,
      payWindowMins: p2pOffersTable.payWindowMins,
      terms: p2pOffersTable.terms,
      status: p2pOffersTable.status,
      minKycLevel: p2pOffersTable.minKycLevel,
      minTrades: p2pOffersTable.minTrades,
      coin: { symbol: coinsTable.symbol, name: coinsTable.name, logoUrl: coinsTable.logoUrl },
      merchant: { uid: usersTable.uid, name: usersTable.name, kycLevel: usersTable.kycLevel },
    })
    .from(p2pOffersTable)
    .innerJoin(coinsTable, eq(p2pOffersTable.coinId, coinsTable.id))
    .innerJoin(usersTable, eq(p2pOffersTable.userId, usersTable.id))
    .where(eq(p2pOffersTable.uid, uid))
    .limit(1);

  if (!row) notFound("Offer");
  ok(res, row);
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/offers  — create offer                                    */
/* ------------------------------------------------------------------ */
const createOfferSchema = z.object({
  side: z.enum(["buy", "sell"]),
  coinSymbol: z.string().toUpperCase(),
  price: z.number().positive(),
  totalQty: z.number().positive(),
  minFiat: z.number().positive(),
  maxFiat: z.number().positive(),
  paymentMethods: z.string().min(1),
  payWindowMins: z.number().int().min(5).max(180).default(15),
  terms: z.string().max(2000).optional(),
  minKycLevel: z.number().int().min(0).default(1),
  minTrades: z.number().int().min(0).default(0),
});

router.post("/offers", requireAuth, validateBody(createOfferSchema), async (req, res) => {
  const data = req.body as z.infer<typeof createOfferSchema>;
  const userId = req.user!.id;

  if (data.minFiat >= data.maxFiat) badRequest("minFiat must be less than maxFiat");

  const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, data.coinSymbol)).limit(1);
  if (!coin) notFound("Coin");

  const [row] = await db
    .insert(p2pOffersTable)
    .values({
      userId,
      side: data.side,
      coinId: coin!.id,
      price: String(data.price),
      totalQty: String(data.totalQty),
      availableQty: String(data.totalQty),
      minFiat: String(data.minFiat),
      maxFiat: String(data.maxFiat),
      paymentMethods: data.paymentMethods,
      payWindowMins: data.payWindowMins,
      terms: data.terms,
      minKycLevel: data.minKycLevel,
      minTrades: data.minTrades,
    })
    .returning();

  created(res, row);
});

/* ------------------------------------------------------------------ */
/*  PATCH /p2p/offers/:uid  — pause/resume/update                       */
/* ------------------------------------------------------------------ */
const updateOfferSchema = z.object({
  status: z.enum(["online", "offline"]).optional(),
  price: z.number().positive().optional(),
  minFiat: z.number().positive().optional(),
  maxFiat: z.number().positive().optional(),
  terms: z.string().max(2000).optional(),
});

router.patch("/offers/:uid", requireAuth, validateBody(updateOfferSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const [offer] = await db.select().from(p2pOffersTable).where(eq(p2pOffersTable.uid, uid)).limit(1);
  if (!offer) notFound("Offer");
  if (offer!.userId !== req.user!.id) forbidden("Not your offer");
  if (offer!.status === "closed") badRequest("Cannot update a closed offer", "OFFER_CLOSED");

  const updates = req.body as z.infer<typeof updateOfferSchema>;
  const dbUpdates: Record<string, unknown> = {};
  if (updates.status) dbUpdates["status"] = updates.status;
  if (updates.price) dbUpdates["price"] = String(updates.price);
  if (updates.minFiat) dbUpdates["minFiat"] = String(updates.minFiat);
  if (updates.maxFiat) dbUpdates["maxFiat"] = String(updates.maxFiat);
  if (updates.terms !== undefined) dbUpdates["terms"] = updates.terms;

  const [updated] = await db.update(p2pOffersTable).set(dbUpdates).where(eq(p2pOffersTable.id, offer!.id)).returning();
  ok(res, updated);
});

/* ------------------------------------------------------------------ */
/*  GET /p2p/orders  — my orders                                        */
/* ------------------------------------------------------------------ */
const ordersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  role: z.enum(["buyer", "seller", "all"]).default("all"),
  status: z.string().optional(),
});

router.get("/orders", requireAuth, validateQuery(ordersQuery), async (req, res) => {
  const { page, limit, role, status } = req.query as unknown as z.infer<typeof ordersQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const roleCondition =
    role === "buyer" ? eq(p2pOrdersTable.buyerId, userId) :
    role === "seller" ? eq(p2pOrdersTable.sellerId, userId) :
    sql`(${p2pOrdersTable.buyerId} = ${userId} OR ${p2pOrdersTable.sellerId} = ${userId})`;

  const conditions = [
    roleCondition,
    status ? eq(p2pOrdersTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(p2pOrdersTable).where(where).orderBy(desc(p2pOrdersTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(p2pOrdersTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/orders  — create order against offer                      */
/* ------------------------------------------------------------------ */
const createOrderSchema = z.object({
  offerUid: z.string(),
  qty: z.number().positive(),
  paymentMethod: z.string(),
  paymentAccount: z.string(),
  paymentLabel: z.string(),
  paymentIfsc: z.string().optional(),
  paymentHolderName: z.string().optional(),
});

router.post("/orders", requireAuth, validateBody(createOrderSchema), async (req, res) => {
  const { offerUid, qty, paymentMethod, paymentAccount, paymentLabel, paymentIfsc, paymentHolderName } = req.body as z.infer<typeof createOrderSchema>;
  const userId = req.user!.id;

  const [offer] = await db.select().from(p2pOffersTable).where(eq(p2pOffersTable.uid, offerUid)).limit(1);
  if (!offer) notFound("Offer");
  if (offer!.status !== "online") badRequest("Offer is not available", "OFFER_UNAVAILABLE");
  if (offer!.userId === userId) badRequest("Cannot trade with yourself", "SELF_TRADE");
  if (qty > Number(offer!.availableQty)) badRequest("Insufficient available quantity");

  const fiatAmount = qty * Number(offer!.price);
  if (fiatAmount < Number(offer!.minFiat)) badRequest(`Minimum order is ₹${offer!.minFiat}`);
  if (fiatAmount > Number(offer!.maxFiat)) badRequest(`Maximum order is ₹${offer!.maxFiat}`);

  const buyerId = offer!.side === "sell" ? userId : offer!.userId;
  const sellerId = offer!.side === "sell" ? offer!.userId : userId;
  const expiresAt = new Date(Date.now() + offer!.payWindowMins * 60 * 1000);

  const [order] = await db
    .insert(p2pOrdersTable)
    .values({
      offerId: offer!.id,
      buyerId,
      sellerId,
      coinId: offer!.coinId,
      price: offer!.price,
      qty: String(qty),
      fiatAmount: String(fiatAmount),
      paymentMethod,
      paymentAccount,
      paymentLabel,
      paymentIfsc,
      paymentHolderName,
      expiresAt,
    })
    .returning();

  created(res, order);
});

/* ------------------------------------------------------------------ */
/*  GET /p2p/orders/:uid                                                */
/* ------------------------------------------------------------------ */
router.get("/orders/:uid", requireAuth, async (req, res) => {
  const uid = String(req.params["uid"]);
  const userId = req.user!.id;

  const [order] = await db.select().from(p2pOrdersTable).where(eq(p2pOrdersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.buyerId !== userId && order!.sellerId !== userId) forbidden("Not your order");
  ok(res, order);
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/orders/:uid/paid                                          */
/* ------------------------------------------------------------------ */
const paidSchema = z.object({ paymentUtr: z.string().optional() });

router.post("/orders/:uid/paid", requireAuth, validateBody(paidSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const { paymentUtr } = req.body as z.infer<typeof paidSchema>;
  const userId = req.user!.id;

  const [order] = await db.select().from(p2pOrdersTable).where(eq(p2pOrdersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.buyerId !== userId) forbidden("Only buyer can mark as paid");
  if (order!.status !== "pending") badRequest("Order is not in pending state", "INVALID_STATUS");

  await db.update(p2pOrdersTable).set({ status: "paid", paidAt: new Date(), paymentUtr }).where(eq(p2pOrdersTable.id, order!.id));
  ok(res, null, "Order marked as paid");
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/orders/:uid/cancel                                        */
/* ------------------------------------------------------------------ */
router.post("/orders/:uid/cancel", requireAuth, async (req, res) => {
  const uid = String(req.params["uid"]);
  const userId = req.user!.id;

  const [order] = await db.select().from(p2pOrdersTable).where(eq(p2pOrdersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.buyerId !== userId && order!.sellerId !== userId) forbidden("Not your order");
  if (!["pending"].includes(order!.status)) badRequest("Order cannot be cancelled at this stage", "INVALID_STATUS");

  await db.update(p2pOrdersTable).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(p2pOrdersTable.id, order!.id));
  ok(res, null, "Order cancelled");
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/orders/:uid/release  — seller releases crypto             */
/* ------------------------------------------------------------------ */
router.post("/orders/:uid/release", requireAuth, async (req, res) => {
  const uid = String(req.params["uid"]);
  const userId = req.user!.id;

  const [order] = await db.select().from(p2pOrdersTable).where(eq(p2pOrdersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.sellerId !== userId) forbidden("Only seller can release");
  if (order!.status !== "paid") badRequest("Order must be in paid status to release", "INVALID_STATUS");

  await db.update(p2pOrdersTable).set({ status: "released", releasedAt: new Date() }).where(eq(p2pOrdersTable.id, order!.id));
  ok(res, null, "Crypto released to buyer");
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/orders/:uid/dispute                                       */
/* ------------------------------------------------------------------ */
const disputeSchema = z.object({ reason: z.string().min(10).max(2000) });

router.post("/orders/:uid/dispute", requireAuth, validateBody(disputeSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const { reason } = req.body as z.infer<typeof disputeSchema>;
  const userId = req.user!.id;

  const [order] = await db.select().from(p2pOrdersTable).where(eq(p2pOrdersTable.uid, uid)).limit(1);
  if (!order) notFound("Order");
  if (order!.buyerId !== userId && order!.sellerId !== userId) forbidden("Not your order");
  if (!["paid", "pending"].includes(order!.status)) badRequest("Cannot dispute at this stage", "INVALID_STATUS");

  await Promise.all([
    db.update(p2pOrdersTable).set({ status: "disputed", disputeOpenedBy: userId, disputeReason: reason, disputeOpenedAt: new Date() }).where(eq(p2pOrdersTable.id, order!.id)),
    db.insert(p2pDisputesTable).values({
      orderId: order!.id,
      openedBy: userId,
      buyerId: order!.buyerId,
      sellerId: order!.sellerId,
      reason,
    }),
  ]);

  ok(res, null, "Dispute opened. Admin will review within 24 hours.");
});

/* ------------------------------------------------------------------ */
/*  GET /p2p/payment-methods                                            */
/* ------------------------------------------------------------------ */
router.get("/payment-methods", requireAuth, async (req, res) => {
  const rows = await db
    .select()
    .from(p2pPaymentMethodsTable)
    .where(and(eq(p2pPaymentMethodsTable.userId, req.user!.id), eq(p2pPaymentMethodsTable.active, true)))
    .orderBy(desc(p2pPaymentMethodsTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  POST /p2p/payment-methods                                           */
/* ------------------------------------------------------------------ */
const addPaymentMethodSchema = z.object({
  method: z.enum(["upi", "imps", "neft", "bank", "paytm", "phonepe", "gpay"]),
  label: z.string().min(1).max(100),
  account: z.string().min(1).max(100),
  ifsc: z.string().optional(),
  holderName: z.string().optional(),
});

router.post("/payment-methods", requireAuth, validateBody(addPaymentMethodSchema), async (req, res) => {
  const data = req.body as z.infer<typeof addPaymentMethodSchema>;
  const [row] = await db.insert(p2pPaymentMethodsTable).values({ userId: req.user!.id, ...data }).returning();
  created(res, row);
});

/* ------------------------------------------------------------------ */
/*  DELETE /p2p/payment-methods/:id                                     */
/* ------------------------------------------------------------------ */
router.delete("/payment-methods/:id", requireAuth, async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(p2pPaymentMethodsTable).where(eq(p2pPaymentMethodsTable.id, id)).limit(1);
  if (!row) notFound("Payment method");
  if (row.userId !== req.user!.id) forbidden("Not your payment method");
  await db.update(p2pPaymentMethodsTable).set({ active: false }).where(eq(p2pPaymentMethodsTable.id, id));
  ok(res, null, "Payment method removed");
});

export default router;
