import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, count } from "drizzle-orm";
import {
  db,
  walletsTable,
  coinsTable,
  networksTable,
  cryptoAddressesTable,
  cryptoDepositsTable,
  cryptoWithdrawalsTable,
  inrDepositsTable,
  inrWithdrawalsTable,
  withdrawalWhitelistTable,
  transfersTable,
} from "@workspace/db";
import { ok, created, noContent, badRequest, notFound, forbidden, paginated } from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";
import { generateSessionToken } from "../../lib/token";

const router = Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ */
/*  GET /wallet/balances                                                */
/* ------------------------------------------------------------------ */
const balancesQuery = z.object({
  walletType: z.string().default("spot"),
  nonZero: z.coerce.boolean().default(false),
});

router.get("/balances", validateQuery(balancesQuery), async (req, res) => {
  const { walletType, nonZero } = req.query as unknown as z.infer<typeof balancesQuery>;
  const userId = req.user!.id;

  const rows = await db
    .select({
      id: walletsTable.id,
      walletType: walletsTable.walletType,
      balance: walletsTable.balance,
      locked: walletsTable.locked,
      p2pLocked: walletsTable.p2pLocked,
      coin: {
        id: coinsTable.id,
        symbol: coinsTable.symbol,
        name: coinsTable.name,
        logoUrl: coinsTable.logoUrl,
        decimals: coinsTable.decimals,
        currentPrice: coinsTable.currentPrice,
      },
    })
    .from(walletsTable)
    .innerJoin(coinsTable, eq(walletsTable.coinId, coinsTable.id))
    .where(and(eq(walletsTable.userId, userId), eq(walletsTable.walletType, walletType)));

  const result = nonZero ? rows.filter((r) => Number(r.balance) > 0 || Number(r.locked) > 0) : rows;
  ok(res, result);
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/deposit-address/:coin/:network                          */
/* ------------------------------------------------------------------ */
router.get("/deposit-address/:coin/:network", async (req, res) => {
  const coinSymbol = req.params["coin"]!.toUpperCase();
  const networkName = req.params["network"]!.toUpperCase();
  const userId = req.user!.id;

  const [coin] = await db.select().from(coinsTable).where(eq(coinsTable.symbol, coinSymbol)).limit(1);
  if (!coin) notFound("Coin");

  const [network] = await db
    .select()
    .from(networksTable)
    .where(and(eq(networksTable.coinId, coin!.id), eq(networksTable.chain, networkName)))
    .limit(1);
  if (!network) notFound("Network");
  if (!network!.depositEnabled) badRequest("Deposits are disabled for this network", "DEPOSIT_DISABLED");

  const existing = await db
    .select()
    .from(cryptoAddressesTable)
    .where(and(
      eq(cryptoAddressesTable.userId, userId),
      eq(cryptoAddressesTable.coinId, coin!.id),
      eq(cryptoAddressesTable.networkId, network!.id),
    ))
    .limit(1);

  if (existing[0]) {
    ok(res, { address: existing[0].address, memo: existing[0].memo, network: network!.name, coin: coin!.symbol });
    return;
  }

  // Generate placeholder address (production would call node/wallet service)
  const address = `zbx_${generateSessionToken().slice(0, 40)}`;
  const [row] = await db
    .insert(cryptoAddressesTable)
    .values({ userId, coinId: coin!.id, networkId: network!.id, address })
    .returning();

  ok(res, { address: row!.address, memo: row!.memo, network: network!.name, coin: coin!.symbol });
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/crypto/deposits                                         */
/* ------------------------------------------------------------------ */
const txHistoryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  coinSymbol: z.string().optional(),
  status: z.string().optional(),
});

router.get("/crypto/deposits", validateQuery(txHistoryQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof txHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(cryptoDepositsTable.userId, userId),
    status ? eq(cryptoDepositsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(cryptoDepositsTable).where(where).orderBy(desc(cryptoDepositsTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(cryptoDepositsTable).where(where),
  ]);
  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  POST /wallet/crypto/withdraw                                        */
/* ------------------------------------------------------------------ */
const cryptoWithdrawSchema = z.object({
  coinSymbol: z.string().toUpperCase(),
  networkChain: z.string().toUpperCase(),
  toAddress: z.string().min(10).max(200),
  memo: z.string().optional(),
  amount: z.number().positive(),
});

router.post("/crypto/withdraw", validateBody(cryptoWithdrawSchema), async (req, res) => {
  const { coinSymbol, networkChain, toAddress, memo, amount } = req.body as z.infer<typeof cryptoWithdrawSchema>;
  const userId = req.user!.id;

  if (req.user!.withdrawLockUntil && req.user!.withdrawLockUntil > new Date()) {
    badRequest("Withdrawals are locked on your account", "WITHDRAW_LOCKED");
  }

  const [coin] = await db.select().from(coinsTable).where(eq(coinsTable.symbol, coinSymbol)).limit(1);
  if (!coin) notFound("Coin");

  const [network] = await db
    .select()
    .from(networksTable)
    .where(and(eq(networksTable.coinId, coin!.id), eq(networksTable.chain, networkChain)))
    .limit(1);
  if (!network) notFound("Network");
  if (!network!.withdrawEnabled) badRequest("Withdrawals are disabled for this network", "WITHDRAW_DISABLED");
  if (amount < Number(network!.minWithdraw)) badRequest(`Minimum withdrawal is ${network!.minWithdraw} ${coinSymbol}`);

  const fee = Math.max(Number(network!.withdrawFee), amount * Number(network!.withdrawFeePercent) / 100);

  const refId = generateSessionToken().slice(0, 32);

  const [row] = await db
    .insert(cryptoWithdrawalsTable)
    .values({
      userId,
      coinId: coin!.id,
      networkId: network!.id,
      amount: String(amount),
      fee: String(fee),
      toAddress,
      memo,
      status: "pending",
    })
    .returning();

  created(res, row, "Withdrawal request submitted");
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/crypto/withdrawals                                      */
/* ------------------------------------------------------------------ */
router.get("/crypto/withdrawals", validateQuery(txHistoryQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof txHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(cryptoWithdrawalsTable.userId, userId),
    status ? eq(cryptoWithdrawalsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(cryptoWithdrawalsTable).where(where).orderBy(desc(cryptoWithdrawalsTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(cryptoWithdrawalsTable).where(where),
  ]);
  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  POST /wallet/inr/deposit                                            */
/* ------------------------------------------------------------------ */
const inrDepositSchema = z.object({
  amount: z.number().min(100),
  utr: z.string().optional(),
  notes: z.string().optional(),
});

router.post("/inr/deposit", validateBody(inrDepositSchema), async (req, res) => {
  const { amount, utr, notes } = req.body as z.infer<typeof inrDepositSchema>;
  const userId = req.user!.id;
  const refId = generateSessionToken().slice(0, 32);

  // Use gatewayId=1 (manual) as default
  const [row] = await db
    .insert(inrDepositsTable)
    .values({ userId, gatewayId: 1, amount: String(amount), utr, notes, refId })
    .returning();

  created(res, row, "Deposit request submitted");
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/inr/deposits                                            */
/* ------------------------------------------------------------------ */
router.get("/inr/deposits", validateQuery(txHistoryQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof txHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(inrDepositsTable.userId, userId),
    status ? eq(inrDepositsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(inrDepositsTable).where(where).orderBy(desc(inrDepositsTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(inrDepositsTable).where(where),
  ]);
  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  POST /wallet/inr/withdraw                                           */
/* ------------------------------------------------------------------ */
const inrWithdrawSchema = z.object({
  bankId: z.number().int().positive(),
  amount: z.number().min(100),
});

router.post("/inr/withdraw", validateBody(inrWithdrawSchema), async (req, res) => {
  const { bankId, amount } = req.body as z.infer<typeof inrWithdrawSchema>;
  const userId = req.user!.id;

  if (req.user!.withdrawLockUntil && req.user!.withdrawLockUntil > new Date()) {
    badRequest("Withdrawals are locked on your account", "WITHDRAW_LOCKED");
  }

  const refId = generateSessionToken().slice(0, 32);

  const [row] = await db
    .insert(inrWithdrawalsTable)
    .values({ userId, bankId, amount: String(amount), refId })
    .returning();

  created(res, row, "INR withdrawal request submitted");
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/inr/withdrawals                                         */
/* ------------------------------------------------------------------ */
router.get("/inr/withdrawals", validateQuery(txHistoryQuery), async (req, res) => {
  const { page, limit, status } = req.query as unknown as z.infer<typeof txHistoryQuery>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const conditions = [
    eq(inrWithdrawalsTable.userId, userId),
    status ? eq(inrWithdrawalsTable.status, status) : undefined,
  ].filter(Boolean) as Parameters<typeof and>;

  const where = and(...conditions);
  const [rows, [totalRow]] = await Promise.all([
    db.select().from(inrWithdrawalsTable).where(where).orderBy(desc(inrWithdrawalsTable.createdAt)).limit(limit).offset(offset),
    db.select({ total: count() }).from(inrWithdrawalsTable).where(where),
  ]);
  paginated(res, rows, Number(totalRow!.total), page, limit);
});

/* ------------------------------------------------------------------ */
/*  GET /wallet/whitelist                                               */
/* ------------------------------------------------------------------ */
router.get("/whitelist", async (req, res) => {
  const rows = await db
    .select()
    .from(withdrawalWhitelistTable)
    .where(eq(withdrawalWhitelistTable.userId, req.user!.id))
    .orderBy(desc(withdrawalWhitelistTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  POST /wallet/whitelist                                              */
/* ------------------------------------------------------------------ */
const addWhitelistSchema = z.object({
  coinSymbol: z.string().toUpperCase().optional(),
  networkChain: z.string().toUpperCase().optional(),
  address: z.string().min(10).max(200),
  memo: z.string().optional(),
  label: z.string().max(100).default(""),
});

router.post("/whitelist", validateBody(addWhitelistSchema), async (req, res) => {
  const { coinSymbol, networkChain, address, memo, label } = req.body as z.infer<typeof addWhitelistSchema>;
  const userId = req.user!.id;

  let coinId: number | undefined;
  let networkId: number | undefined;

  if (coinSymbol) {
    const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, coinSymbol)).limit(1);
    if (!coin) notFound("Coin");
    coinId = coin!.id;
  }

  if (networkChain && coinId) {
    const [network] = await db
      .select({ id: networksTable.id })
      .from(networksTable)
      .where(and(eq(networksTable.coinId, coinId), eq(networksTable.chain, networkChain)))
      .limit(1);
    if (network) networkId = network.id;
  }

  // 24h lock before whitelist can be used
  const unlocksAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const [row] = await db
    .insert(withdrawalWhitelistTable)
    .values({ userId, coinId, networkId, address, memo, label, unlocksAt })
    .returning();

  created(res, row, "Address whitelisted. It will be active after 24 hours.");
});

/* ------------------------------------------------------------------ */
/*  DELETE /wallet/whitelist/:uid                                       */
/* ------------------------------------------------------------------ */
router.delete("/whitelist/:uid", async (req, res) => {
  const uid = req.params["uid"]!;
  const [row] = await db.select().from(withdrawalWhitelistTable).where(eq(withdrawalWhitelistTable.uid, uid)).limit(1);
  if (!row) notFound("Whitelist entry");
  if (row.userId !== req.user!.id) forbidden("Not your whitelist entry");
  await db.delete(withdrawalWhitelistTable).where(eq(withdrawalWhitelistTable.id, row.id));
  noContent(res);
});

/* ------------------------------------------------------------------ */
/*  POST /wallet/transfer  — internal wallet transfer                   */
/* ------------------------------------------------------------------ */
const transferSchema = z.object({
  fromWallet: z.enum(["spot", "futures", "earn"]),
  toWallet: z.enum(["spot", "futures", "earn"]),
  coinSymbol: z.string().toUpperCase(),
  amount: z.number().positive(),
});

router.post("/transfer", validateBody(transferSchema), async (req, res) => {
  const { fromWallet, toWallet, coinSymbol, amount } = req.body as z.infer<typeof transferSchema>;
  const userId = req.user!.id;

  if (fromWallet === toWallet) badRequest("Source and destination wallets must be different");

  const [coin] = await db.select({ id: coinsTable.id }).from(coinsTable).where(eq(coinsTable.symbol, coinSymbol)).limit(1);
  if (!coin) notFound("Coin");

  const [row] = await db
    .insert(transfersTable)
    .values({ userId, fromWallet, toWallet, coinId: coin!.id, amount: String(amount), status: "completed" })
    .returning();

  created(res, row, "Transfer completed");
});

export default router;
