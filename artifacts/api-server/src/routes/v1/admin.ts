import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, ilike, count, sql } from "drizzle-orm";
import {
  db,
  usersTable,
  kycRecordsTable,
  ordersTable,
  tradesTable,
  cryptoWithdrawalsTable,
  inrWithdrawalsTable,
  inrDepositsTable,
  coinsTable,
  pairsTable,
  p2pDisputesTable,
  p2pOrdersTable,
  exchangeSettingsTable,
  walletsTable,
} from "@workspace/db";
import { ok, badRequest, notFound, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";
import { requireAdmin } from "../../middlewares/admin";

const router = Router();
router.use(requireAuth, requireAdmin);

/* ------------------------------------------------------------------ */
/*  GET /admin/stats                                                    */
/* ------------------------------------------------------------------ */
router.get("/stats", async (_req, res) => {
  const now = new Date();
  const day = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [
    [{ totalUsers }],
    [{ newUsers24h }],
    [{ pendingKyc }],
    [{ openOrders }],
    [{ pendingCryptoWithdrawals }],
    [{ pendingInrWithdrawals }],
  ] = await Promise.all([
    db.select({ totalUsers: count() }).from(usersTable),
    db.select({ newUsers24h: count() }).from(usersTable).where(sql`${usersTable.createdAt} >= ${day}`),
    db.select({ pendingKyc: count() }).from(kycRecordsTable).where(eq(kycRecordsTable.status, "pending")),
    db.select({ openOrders: count() }).from(ordersTable).where(eq(ordersTable.status, "open")),
    db.select({ pendingCryptoWithdrawals: count() }).from(cryptoWithdrawalsTable).where(eq(cryptoWithdrawalsTable.status, "pending")),
    db.select({ pendingInrWithdrawals: count() }).from(inrWithdrawalsTable).where(eq(inrWithdrawalsTable.status, "pending")),
  ]);

  ok(res, {
    users: { total: Number(totalUsers), new24h: Number(newUsers24h) },
    kyc: { pending: Number(pendingKyc) },
    orders: { open: Number(openOrders) },
    withdrawals: {
      cryptoPending: Number(pendingCryptoWithdrawals),
      inrPending: Number(pendingInrWithdrawals),
    },
  });
});

/* ------------------------------------------------------------------ */
/*  GET /admin/users                                                    */
/* ------------------------------------------------------------------ */
const usersListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().optional(),
  role: z.string().optional(),
  status: z.string().optional(),
  kycLevel: z.coerce.number().int().optional(),
});

router.get("/users", validateQuery(usersListQuery), async (req, res) => {
  const { page, limit, search, role, status, kycLevel } = req.query as unknown as z.infer<typeof usersListQuery>;
  const offset = (page - 1) * limit;

  const conditions = [
    search ? sql`(${usersTable.email} ILIKE ${"%" + search + "%"} OR ${usersTable.name} ILIKE ${"%" + search + "%"} OR ${usersTable.phone} ILIKE ${"%" + search + "%"})` : undefined,
    role ? eq(usersTable.role, role) : undefined,
    status ? eq(usersTable.status, status) : undefined,
    kycLevel !== undefined ? eq(usersTable.kycLevel, kycLevel) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: usersTable.id,
        uid: usersTable.uid,
        email: usersTable.email,
        phone: usersTable.phone,
        name: usersTable.name,
        role: usersTable.role,
        status: usersTable.status,
        kycLevel: usersTable.kycLevel,
        vipTier: usersTable.vipTier,
        emailVerified: usersTable.emailVerified,
        phoneVerified: usersTable.phoneVerified,
        twoFaEnabled: usersTable.twoFaEnabled,
        lastLoginAt: usersTable.lastLoginAt,
        createdAt: usersTable.createdAt,
      })
      .from(usersTable)
      .where(where)
      .orderBy(desc(usersTable.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(usersTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/users/:id                                                */
/* ------------------------------------------------------------------ */
router.get("/users/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [user] = await db
    .select({
      id: usersTable.id,
      uid: usersTable.uid,
      email: usersTable.email,
      phone: usersTable.phone,
      name: usersTable.name,
      role: usersTable.role,
      status: usersTable.status,
      kycLevel: usersTable.kycLevel,
      vipTier: usersTable.vipTier,
      emailVerified: usersTable.emailVerified,
      phoneVerified: usersTable.phoneVerified,
      twoFaEnabled: usersTable.twoFaEnabled,
      referralCode: usersTable.referralCode,
      referredBy: usersTable.referredBy,
      withdrawLockUntil: usersTable.withdrawLockUntil,
      lastLoginAt: usersTable.lastLoginAt,
      createdAt: usersTable.createdAt,
      updatedAt: usersTable.updatedAt,
    })
    .from(usersTable)
    .where(eq(usersTable.id, id))
    .limit(1);

  if (!user) notFound("User");

  const [kyc, wallets] = await Promise.all([
    db.select().from(kycRecordsTable).where(eq(kycRecordsTable.userId, id)).orderBy(kycRecordsTable.level),
    db
      .select({
        walletType: walletsTable.walletType,
        balance: walletsTable.balance,
        locked: walletsTable.locked,
        coin: { symbol: coinsTable.symbol, name: coinsTable.name },
      })
      .from(walletsTable)
      .innerJoin(coinsTable, eq(walletsTable.coinId, coinsTable.id))
      .where(eq(walletsTable.userId, id)),
  ]);

  ok(res, { ...user, kyc, wallets });
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/users/:id                                              */
/* ------------------------------------------------------------------ */
const updateUserSchema = z.object({
  status: z.enum(["active", "suspended", "banned"]).optional(),
  role: z.enum(["user", "admin", "superadmin"]).optional(),
  kycLevel: z.number().int().min(0).max(3).optional(),
  vipTier: z.number().int().min(0).max(5).optional(),
  emailVerified: z.boolean().optional(),
  phoneVerified: z.boolean().optional(),
  withdrawLockUntil: z.string().datetime().nullable().optional(),
});

router.patch("/users/:id", validateBody(updateUserSchema), async (req, res) => {
  const id = Number(req.params["id"]);
  const data = req.body as z.infer<typeof updateUserSchema>;

  const updates: Record<string, unknown> = { ...data };
  if (data.withdrawLockUntil !== undefined) {
    updates["withdrawLockUntil"] = data.withdrawLockUntil ? new Date(data.withdrawLockUntil) : null;
  }

  const [updated] = await db.update(usersTable).set(updates).where(eq(usersTable.id, id)).returning();
  if (!updated) notFound("User");
  ok(res, updated, "User updated");
});

/* ------------------------------------------------------------------ */
/*  GET /admin/kyc                                                      */
/* ------------------------------------------------------------------ */
const kycListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().default("pending"),
  level: z.coerce.number().int().optional(),
});

router.get("/kyc", validateQuery(kycListQuery), async (req, res) => {
  const { page, limit, status, level } = req.query as unknown as z.infer<typeof kycListQuery>;
  const offset = (page - 1) * limit;

  const conditions = [
    eq(kycRecordsTable.status, status),
    level !== undefined ? eq(kycRecordsTable.level, level) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: kycRecordsTable.id,
        userId: kycRecordsTable.userId,
        level: kycRecordsTable.level,
        status: kycRecordsTable.status,
        fullName: kycRecordsTable.fullName,
        panNumber: kycRecordsTable.panNumber,
        aadhaarNumber: kycRecordsTable.aadhaarNumber,
        createdAt: kycRecordsTable.createdAt,
        user: {
          email: usersTable.email,
          name: usersTable.name,
          phone: usersTable.phone,
        },
      })
      .from(kycRecordsTable)
      .innerJoin(usersTable, eq(kycRecordsTable.userId, usersTable.id))
      .where(where)
      .orderBy(desc(kycRecordsTable.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(kycRecordsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/kyc/:id                                                */
/* ------------------------------------------------------------------ */
const reviewKycSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  rejectReason: z.string().optional(),
});

router.patch("/kyc/:id", validateBody(reviewKycSchema), async (req, res) => {
  const id = Number(req.params["id"]);
  const { status, rejectReason } = req.body as z.infer<typeof reviewKycSchema>;
  const reviewerId = req.user!.id;

  if (status === "rejected" && !rejectReason) badRequest("Reject reason is required");

  const [record] = await db.select().from(kycRecordsTable).where(eq(kycRecordsTable.id, id)).limit(1);
  if (!record) notFound("KYC record");

  await db
    .update(kycRecordsTable)
    .set({ status, rejectReason: rejectReason ?? null, reviewedBy: reviewerId, reviewedAt: new Date() })
    .where(eq(kycRecordsTable.id, id));

  // If approved, update user's kyc_level
  if (status === "approved") {
    const currentUser = await db.select({ kycLevel: usersTable.kycLevel }).from(usersTable).where(eq(usersTable.id, record.userId)).limit(1);
    if (currentUser[0] && currentUser[0].kycLevel < record.level) {
      await db.update(usersTable).set({ kycLevel: record.level }).where(eq(usersTable.id, record.userId));
    }
  }

  ok(res, null, `KYC ${status}`);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/orders                                                   */
/* ------------------------------------------------------------------ */
const adminOrdersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  userId: z.coerce.number().int().optional(),
  symbol: z.string().optional(),
  status: z.string().optional(),
  side: z.string().optional(),
});

router.get("/orders", validateQuery(adminOrdersQuery), async (req, res) => {
  const { page, limit, userId, symbol, status, side } = req.query as unknown as z.infer<typeof adminOrdersQuery>;
  const offset = (page - 1) * limit;

  let pairId: number | undefined;
  if (symbol) {
    const [pair] = await db.select({ id: pairsTable.id }).from(pairsTable).where(eq(pairsTable.symbol, symbol.toUpperCase())).limit(1);
    if (pair) pairId = pair.id;
  }

  const conditions = [
    userId ? eq(ordersTable.userId, userId) : undefined,
    pairId ? eq(ordersTable.pairId, pairId) : undefined,
    status ? eq(ordersTable.status, status) : undefined,
    side ? eq(ordersTable.side, side) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(ordersTable).where(where).orderBy(desc(ordersTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(ordersTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/withdrawals/crypto                                       */
/* ------------------------------------------------------------------ */
const withdrawalListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z.string().default("pending"),
});

router.get("/withdrawals/crypto", validateQuery(withdrawalListQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof withdrawalListQuery>;
  const offset = (page - 1) * limit;

  const conditions = [
    status !== "all" ? eq(cryptoWithdrawalsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: cryptoWithdrawalsTable.id,
        uid: cryptoWithdrawalsTable.uid,
        userId: cryptoWithdrawalsTable.userId,
        coinId: cryptoWithdrawalsTable.coinId,
        amount: cryptoWithdrawalsTable.amount,
        fee: cryptoWithdrawalsTable.fee,
        toAddress: cryptoWithdrawalsTable.toAddress,
        status: cryptoWithdrawalsTable.status,
        createdAt: cryptoWithdrawalsTable.createdAt,
        user: { email: usersTable.email, name: usersTable.name },
        coin: { symbol: coinsTable.symbol, name: coinsTable.name },
      })
      .from(cryptoWithdrawalsTable)
      .innerJoin(usersTable, eq(cryptoWithdrawalsTable.userId, usersTable.id))
      .innerJoin(coinsTable, eq(cryptoWithdrawalsTable.coinId, coinsTable.id))
      .where(where)
      .orderBy(desc(cryptoWithdrawalsTable.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(cryptoWithdrawalsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/withdrawals/crypto/:uid                                */
/* ------------------------------------------------------------------ */
const reviewWithdrawalSchema = z.object({
  status: z.enum(["approved", "rejected", "processing"]),
  txHash: z.string().optional(),
  rejectReason: z.string().optional(),
});

router.patch("/withdrawals/crypto/:uid", validateBody(reviewWithdrawalSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const { status, txHash, rejectReason } = req.body as z.infer<typeof reviewWithdrawalSchema>;

  const [row] = await db.select().from(cryptoWithdrawalsTable).where(eq(cryptoWithdrawalsTable.uid, uid)).limit(1);
  if (!row) notFound("Withdrawal");

  const updates: Record<string, unknown> = { status, reviewedBy: req.user!.id };
  if (status === "approved" || status === "processing") {
    updates["processedAt"] = new Date();
    if (txHash) updates["txHash"] = txHash;
  }
  if (status === "rejected") updates["rejectReason"] = rejectReason;

  await db.update(cryptoWithdrawalsTable).set(updates).where(eq(cryptoWithdrawalsTable.id, row.id));
  ok(res, null, `Withdrawal ${status}`);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/withdrawals/inr                                          */
/* ------------------------------------------------------------------ */
router.get("/withdrawals/inr", validateQuery(withdrawalListQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof withdrawalListQuery>;
  const offset = (page - 1) * limit;

  const conditions = [status !== "all" ? eq(inrWithdrawalsTable.status, status) : undefined].filter(Boolean) as Parameters<typeof and>;
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: inrWithdrawalsTable.id,
        uid: inrWithdrawalsTable.uid,
        userId: inrWithdrawalsTable.userId,
        amount: inrWithdrawalsTable.amount,
        fee: inrWithdrawalsTable.fee,
        status: inrWithdrawalsTable.status,
        createdAt: inrWithdrawalsTable.createdAt,
        user: { email: usersTable.email, name: usersTable.name },
      })
      .from(inrWithdrawalsTable)
      .innerJoin(usersTable, eq(inrWithdrawalsTable.userId, usersTable.id))
      .where(where)
      .orderBy(desc(inrWithdrawalsTable.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(inrWithdrawalsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/withdrawals/inr/:uid                                   */
/* ------------------------------------------------------------------ */
router.patch("/withdrawals/inr/:uid", validateBody(reviewWithdrawalSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const { status, rejectReason } = req.body as z.infer<typeof reviewWithdrawalSchema>;

  const [row] = await db.select().from(inrWithdrawalsTable).where(eq(inrWithdrawalsTable.uid, uid)).limit(1);
  if (!row) notFound("INR Withdrawal");

  const updates: Record<string, unknown> = { status, reviewedBy: req.user!.id, processedAt: new Date() };
  if (status === "rejected") updates["rejectReason"] = rejectReason;

  await db.update(inrWithdrawalsTable).set(updates).where(eq(inrWithdrawalsTable.id, row.id));
  ok(res, null, `INR withdrawal ${status}`);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/deposits/inr                                             */
/* ------------------------------------------------------------------ */
router.get("/deposits/inr", validateQuery(withdrawalListQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof withdrawalListQuery>;
  const offset = (page - 1) * limit;

  const conditions = [status !== "all" ? eq(inrDepositsTable.status, status) : undefined].filter(Boolean) as Parameters<typeof and>;
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    db
      .select({
        id: inrDepositsTable.id,
        uid: inrDepositsTable.uid,
        userId: inrDepositsTable.userId,
        amount: inrDepositsTable.amount,
        fee: inrDepositsTable.fee,
        utr: inrDepositsTable.utr,
        status: inrDepositsTable.status,
        createdAt: inrDepositsTable.createdAt,
        user: { email: usersTable.email, name: usersTable.name },
      })
      .from(inrDepositsTable)
      .innerJoin(usersTable, eq(inrDepositsTable.userId, usersTable.id))
      .where(where)
      .orderBy(desc(inrDepositsTable.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(inrDepositsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/deposits/inr/:uid                                      */
/* ------------------------------------------------------------------ */
const reviewDepositSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  notes: z.string().optional(),
});

router.patch("/deposits/inr/:uid", validateBody(reviewDepositSchema), async (req, res) => {
  const uid = String(req.params["uid"]);
  const { status, notes } = req.body as z.infer<typeof reviewDepositSchema>;

  const [row] = await db.select().from(inrDepositsTable).where(eq(inrDepositsTable.uid, uid)).limit(1);
  if (!row) notFound("INR Deposit");

  await db.update(inrDepositsTable).set({
    status,
    notes: notes ?? row.notes,
    reviewedBy: req.user!.id,
    processedAt: new Date(),
  }).where(eq(inrDepositsTable.id, row.id));

  ok(res, null, `Deposit ${status}`);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/coins                                                    */
/* ------------------------------------------------------------------ */
const adminCoinsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().optional(),
  status: z.string().optional(),
});

router.get("/coins", validateQuery(adminCoinsQuery), async (req, res) => {
  const { page, limit, search, status } = req.query as unknown as z.infer<typeof adminCoinsQuery>;
  const offset = (page - 1) * limit;

  const conditions = [
    status ? eq(coinsTable.status, status) : undefined,
    search ? sql`(${coinsTable.symbol} ILIKE ${"%" + search + "%"} OR ${coinsTable.name} ILIKE ${"%" + search + "%"})` : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(coinsTable).where(where).orderBy(coinsTable.symbol).limit(limit).offset(offset),
    db.select({ total: count() }).from(coinsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/coins/:id                                              */
/* ------------------------------------------------------------------ */
const updateCoinSchema = z.object({
  status: z.enum(["active", "maintenance", "delisted"]).optional(),
  isListed: z.boolean().optional(),
  currentPrice: z.number().positive().optional(),
  manualPrice: z.number().positive().nullable().optional(),
  priceSource: z.string().optional(),
  logoUrl: z.string().url().optional(),
  description: z.string().optional(),
  infoUrl: z.string().url().optional(),
});

router.patch("/coins/:id", validateBody(updateCoinSchema), async (req, res) => {
  const id = Number(req.params["id"]);
  const data = req.body as z.infer<typeof updateCoinSchema>;

  const updates: Record<string, unknown> = {};
  if (data.status !== undefined) updates["status"] = data.status;
  if (data.isListed !== undefined) updates["isListed"] = data.isListed;
  if (data.currentPrice !== undefined) updates["currentPrice"] = String(data.currentPrice);
  if (data.manualPrice !== undefined) updates["manualPrice"] = data.manualPrice !== null ? String(data.manualPrice) : null;
  if (data.priceSource !== undefined) updates["priceSource"] = data.priceSource;
  if (data.logoUrl !== undefined) updates["logoUrl"] = data.logoUrl;
  if (data.description !== undefined) updates["description"] = data.description;
  if (data.infoUrl !== undefined) updates["infoUrl"] = data.infoUrl;

  const [updated] = await db.update(coinsTable).set(updates).where(eq(coinsTable.id, id)).returning();
  if (!updated) notFound("Coin");
  ok(res, updated);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/pairs                                                    */
/* ------------------------------------------------------------------ */
router.get("/pairs", validateQuery(adminCoinsQuery), async (req, res) => {
  const { page, limit, search, status } = req.query as unknown as z.infer<typeof adminCoinsQuery>;
  const offset = (page - 1) * limit;

  const conditions = [
    status ? eq(pairsTable.status, status) : undefined,
    search ? ilike(pairsTable.symbol, `%${search}%`) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(pairsTable).where(where).orderBy(pairsTable.symbol).limit(limit).offset(offset),
    db.select({ total: count() }).from(pairsTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/pairs/:id                                              */
/* ------------------------------------------------------------------ */
const updatePairSchema = z.object({
  tradingEnabled: z.boolean().optional(),
  futuresEnabled: z.boolean().optional(),
  status: z.enum(["active", "maintenance", "delisted"]).optional(),
  takerFee: z.number().min(0).max(1).optional(),
  makerFee: z.number().min(0).max(1).optional(),
  minQty: z.number().positive().optional(),
  maxQty: z.number().positive().optional(),
  minNotional: z.number().positive().optional(),
  maxLeverage: z.number().int().min(1).max(200).optional(),
  marketSlippagePct: z.number().min(0).optional(),
});

router.patch("/pairs/:id", validateBody(updatePairSchema), async (req, res) => {
  const id = Number(req.params["id"]);
  const data = req.body as z.infer<typeof updatePairSchema>;

  const updates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (["takerFee", "makerFee", "minQty", "maxQty", "minNotional", "marketSlippagePct"].includes(key)) {
      updates[key] = String(value);
    } else {
      updates[key] = value;
    }
  }

  const [updated] = await db.update(pairsTable).set(updates).where(eq(pairsTable.id, id)).returning();
  if (!updated) notFound("Pair");
  ok(res, updated);
});

/* ------------------------------------------------------------------ */
/*  GET /admin/settings                                                 */
/* ------------------------------------------------------------------ */
router.get("/settings", async (_req, res) => {
  const rows = await db.select().from(exchangeSettingsTable).orderBy(exchangeSettingsTable.key);
  const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  ok(res, settings);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/settings                                               */
/* ------------------------------------------------------------------ */
const updateSettingsSchema = z.object({ settings: z.record(z.string(), z.string()) });

router.patch("/settings", validateBody(updateSettingsSchema), async (req, res) => {
  const { settings } = req.body as z.infer<typeof updateSettingsSchema>;

  await Promise.all(
    (Object.entries(settings) as Array<[string, string]>).map(([k, v]) =>
      db
        .insert(exchangeSettingsTable)
        .values({ key: k, value: v })
        .onConflictDoUpdate({ target: exchangeSettingsTable.key, set: { value: v, updatedAt: new Date() } }),
    ),
  );

  ok(res, null, "Settings updated");
});

/* ------------------------------------------------------------------ */
/*  GET /admin/p2p/disputes                                             */
/* ------------------------------------------------------------------ */
const disputesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().default("open"),
});

router.get("/p2p/disputes", validateQuery(disputesQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof disputesQuery>;
  const offset = (page - 1) * limit;

  const conditions = [status !== "all" ? eq(p2pDisputesTable.status, status) : undefined].filter(Boolean) as Parameters<typeof and>;
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, [totalRow]] = await Promise.all([
    db.select().from(p2pDisputesTable).where(where).orderBy(desc(p2pDisputesTable.openedAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(p2pDisputesTable).where(where),
  ]);

  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  PATCH /admin/p2p/disputes/:id                                       */
/* ------------------------------------------------------------------ */
const resolveDisputeSchema = z.object({
  resolution: z.enum(["release", "refund", "escalate"]),
  notes: z.string().optional(),
});

router.patch("/p2p/disputes/:id", validateBody(resolveDisputeSchema), async (req, res) => {
  const id = Number(req.params["id"]);
  const { resolution, notes } = req.body as z.infer<typeof resolveDisputeSchema>;

  const [dispute] = await db.select().from(p2pDisputesTable).where(eq(p2pDisputesTable.id, id)).limit(1);
  if (!dispute) notFound("Dispute");

  await db
    .update(p2pDisputesTable)
    .set({ status: "resolved", resolution, resolvedBy: req.user!.id, resolvedAt: new Date(), notes })
    .where(eq(p2pDisputesTable.id, id));

  // Update the P2P order status
  const orderStatus = resolution === "release" ? "released" : resolution === "refund" ? "cancelled" : "disputed";
  await db.update(p2pOrdersTable).set({ status: orderStatus, disputeResolution: resolution }).where(eq(p2pOrdersTable.id, dispute!.orderId));

  ok(res, null, `Dispute resolved: ${resolution}`);
});

export default router;
