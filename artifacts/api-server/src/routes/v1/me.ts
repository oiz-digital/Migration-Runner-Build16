import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, desc, gt, isNull, count, lt } from "drizzle-orm";
import {
  db,
  usersTable,
  sessionsTable,
  kycRecordsTable,
  bankAccountsTable,
  userNotificationsTable,
  userApiKeysTable,
  priceAlertsTable,
} from "@workspace/db";
import { hashPassword, verifyPassword, hashPin, verifyPin } from "../../lib/hash";
import { generateSessionToken, generateApiKeyId, generateApiSecret } from "../../lib/token";
import {
  ok,
  created,
  noContent,
  badRequest,
  unauthorized,
  conflict,
  notFound,
  forbidden,
  paginated,
} from "../../lib/response";
import { validateBody, validateQuery } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";

const router = Router();
router.use(requireAuth);

/* ------------------------------------------------------------------ */
/*  GET /me                                                             */
/* ------------------------------------------------------------------ */
router.get("/", async (req, res) => {
  const { passwordHash: _ph, pinHash: _pi, ...safeUser } = req.user!;
  ok(res, safeUser);
});

/* ------------------------------------------------------------------ */
/*  PATCH /me                                                           */
/* ------------------------------------------------------------------ */
const updateProfileSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  avatarUrl: z.string().url().optional(),
  appVersion: z.string().max(20).optional(),
});

router.patch("/", validateBody(updateProfileSchema), async (req, res) => {
  const data = req.body as z.infer<typeof updateProfileSchema>;
  const [updated] = await db
    .update(usersTable)
    .set(data)
    .where(eq(usersTable.id, req.user!.id))
    .returning();
  const { passwordHash: _ph, pinHash: _pi, ...safeUser } = updated!;
  ok(res, safeUser, "Profile updated");
});

/* ------------------------------------------------------------------ */
/*  PUT /me/password                                                    */
/* ------------------------------------------------------------------ */
const changePasswordSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(8).max(128),
});

router.put("/password", validateBody(changePasswordSchema), async (req, res) => {
  const { currentPassword, newPassword } = req.body as z.infer<typeof changePasswordSchema>;
  const valid = await verifyPassword(currentPassword, req.user!.passwordHash);
  if (!valid) unauthorized("Current password is incorrect");

  const passwordHash = await hashPassword(newPassword);
  await db.update(usersTable).set({ passwordHash }).where(eq(usersTable.id, req.user!.id));
  ok(res, null, "Password changed successfully");
});

/* ------------------------------------------------------------------ */
/*  GET /me/sessions                                                    */
/* ------------------------------------------------------------------ */
router.get("/sessions", async (req, res) => {
  const rows = await db
    .select()
    .from(sessionsTable)
    .where(and(eq(sessionsTable.userId, req.user!.id), gt(sessionsTable.expiresAt, new Date())))
    .orderBy(desc(sessionsTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  DELETE /me/sessions/:id                                             */
/* ------------------------------------------------------------------ */
router.delete("/sessions/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, id)).limit(1);
  if (!row || row.userId !== req.user!.id) notFound("Session");
  await db.delete(sessionsTable).where(eq(sessionsTable.id, id));
  noContent(res);
});

/* ------------------------------------------------------------------ */
/*  POST /me/pin  — set PIN                                             */
/* ------------------------------------------------------------------ */
const setPinSchema = z.object({
  pin: z.string().length(6).regex(/^\d{6}$/),
});

router.post("/pin", validateBody(setPinSchema), async (req, res) => {
  if (req.user!.pinHash) conflict("PIN already set, use PUT /me/pin to change it");
  const pinHash = await hashPin((req.body as z.infer<typeof setPinSchema>).pin);
  await db.update(usersTable).set({ pinHash, pinAttempts: 0 }).where(eq(usersTable.id, req.user!.id));
  ok(res, null, "PIN set successfully");
});

/* ------------------------------------------------------------------ */
/*  PUT /me/pin  — change PIN                                           */
/* ------------------------------------------------------------------ */
const changePinSchema = z.object({
  currentPin: z.string().length(6),
  newPin: z.string().length(6).regex(/^\d{6}$/),
});

router.put("/pin", validateBody(changePinSchema), async (req, res) => {
  const { currentPin, newPin } = req.body as z.infer<typeof changePinSchema>;
  if (!req.user!.pinHash) badRequest("PIN not set, use POST /me/pin first", "PIN_NOT_SET");

  if (req.user!.pinLockedUntil && req.user!.pinLockedUntil > new Date()) {
    forbidden("PIN is locked due to too many failed attempts");
  }

  const valid = await verifyPin(currentPin, req.user!.pinHash!);
  if (!valid) {
    const attempts = req.user!.pinAttempts + 1;
    const updates: Record<string, unknown> = { pinAttempts: attempts };
    if (attempts >= 5) updates["pinLockedUntil"] = new Date(Date.now() + 30 * 60 * 1000);
    await db.update(usersTable).set(updates).where(eq(usersTable.id, req.user!.id));
    badRequest("Current PIN is incorrect", "INVALID_PIN");
  }

  const pinHash = await hashPin(newPin);
  await db.update(usersTable).set({ pinHash, pinAttempts: 0, pinLockedUntil: null }).where(eq(usersTable.id, req.user!.id));
  ok(res, null, "PIN changed successfully");
});

/* ------------------------------------------------------------------ */
/*  POST /me/pin/verify                                                 */
/* ------------------------------------------------------------------ */
const verifyPinSchema = z.object({ pin: z.string().length(6) });

router.post("/pin/verify", validateBody(verifyPinSchema), async (req, res) => {
  if (!req.user!.pinHash) badRequest("PIN not set", "PIN_NOT_SET");

  if (req.user!.pinLockedUntil && req.user!.pinLockedUntil > new Date()) {
    forbidden("PIN is locked due to too many failed attempts");
  }

  const valid = await verifyPin((req.body as z.infer<typeof verifyPinSchema>).pin, req.user!.pinHash!);
  if (!valid) {
    const attempts = req.user!.pinAttempts + 1;
    const updates: Record<string, unknown> = { pinAttempts: attempts };
    if (attempts >= 5) updates["pinLockedUntil"] = new Date(Date.now() + 30 * 60 * 1000);
    await db.update(usersTable).set(updates).where(eq(usersTable.id, req.user!.id));
    badRequest("Invalid PIN", "INVALID_PIN");
  }

  await db.update(usersTable).set({ pinAttempts: 0 }).where(eq(usersTable.id, req.user!.id));
  ok(res, { verified: true });
});

/* ------------------------------------------------------------------ */
/*  PATCH /me/device                                                    */
/* ------------------------------------------------------------------ */
const updateDeviceSchema = z.object({
  fcmToken: z.string().optional(),
  biometricEnabled: z.boolean().optional(),
  appVersion: z.string().max(20).optional(),
});

router.patch("/device", validateBody(updateDeviceSchema), async (req, res) => {
  const data = req.body as z.infer<typeof updateDeviceSchema>;
  await db.update(usersTable).set(data).where(eq(usersTable.id, req.user!.id));
  ok(res, null, "Device settings updated");
});

/* ------------------------------------------------------------------ */
/*  GET /me/kyc                                                         */
/* ------------------------------------------------------------------ */
router.get("/kyc", async (req, res) => {
  const records = await db
    .select()
    .from(kycRecordsTable)
    .where(eq(kycRecordsTable.userId, req.user!.id))
    .orderBy(kycRecordsTable.level);
  ok(res, records);
});

/* ------------------------------------------------------------------ */
/*  POST /me/kyc                                                        */
/* ------------------------------------------------------------------ */
const submitKycSchema = z.object({
  level: z.number().int().min(1).max(3),
  fullName: z.string().optional(),
  dob: z.string().optional(),
  address: z.string().optional(),
  panNumber: z.string().optional(),
  aadhaarNumber: z.string().optional(),
  panDocUrl: z.string().url().optional(),
  aadhaarDocUrl: z.string().url().optional(),
  aadhaarDocBackUrl: z.string().url().optional(),
  selfieUrl: z.string().url().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

router.post("/kyc", validateBody(submitKycSchema), async (req, res) => {
  const { level, extra, ...fields } = req.body as z.infer<typeof submitKycSchema>;

  const existing = await db
    .select()
    .from(kycRecordsTable)
    .where(and(eq(kycRecordsTable.userId, req.user!.id), eq(kycRecordsTable.level, level)))
    .limit(1);

  if (existing[0]?.status === "approved") conflict("This KYC level is already approved");

  const extraStr = extra ? JSON.stringify(extra) : "{}";

  let record;
  if (existing[0]) {
    const [updated] = await db
      .update(kycRecordsTable)
      .set({ ...fields, extra: extraStr, status: "pending", rejectReason: null })
      .where(eq(kycRecordsTable.id, existing[0].id))
      .returning();
    record = updated;
  } else {
    const [inserted] = await db
      .insert(kycRecordsTable)
      .values({ userId: req.user!.id, level, ...fields, extra: extraStr })
      .returning();
    record = inserted;
  }

  created(res, record, "KYC submission received");
});

/* ------------------------------------------------------------------ */
/*  GET /me/bank-accounts                                               */
/* ------------------------------------------------------------------ */
router.get("/bank-accounts", async (req, res) => {
  const rows = await db
    .select()
    .from(bankAccountsTable)
    .where(eq(bankAccountsTable.userId, req.user!.id))
    .orderBy(desc(bankAccountsTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  POST /me/bank-accounts                                              */
/* ------------------------------------------------------------------ */
const addBankSchema = z.object({
  bankName: z.string().min(1).max(100),
  accountNumber: z.string().min(9).max(18),
  ifsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/),
  holderName: z.string().min(1).max(100),
});

router.post("/bank-accounts", validateBody(addBankSchema), async (req, res) => {
  const data = req.body as z.infer<typeof addBankSchema>;
  const [row] = await db
    .insert(bankAccountsTable)
    .values({ userId: req.user!.id, ...data })
    .returning();
  created(res, row);
});

/* ------------------------------------------------------------------ */
/*  DELETE /me/bank-accounts/:id                                        */
/* ------------------------------------------------------------------ */
router.delete("/bank-accounts/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(bankAccountsTable).where(eq(bankAccountsTable.id, id)).limit(1);
  if (!row || row.userId !== req.user!.id) notFound("Bank account");
  await db.delete(bankAccountsTable).where(eq(bankAccountsTable.id, id));
  noContent(res);
});

/* ------------------------------------------------------------------ */
/*  GET /me/notifications                                               */
/* ------------------------------------------------------------------ */
const notifQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  unread: z.coerce.boolean().optional(),
});

router.get("/notifications", validateQuery(notifQuerySchema), async (req, res) => {
  const { page, limit, unread } = req.query as unknown as z.infer<typeof notifQuerySchema>;
  const offset = (page - 1) * limit;
  const userId = req.user!.id;

  const base = and(
    eq(userNotificationsTable.userId, userId),
    unread ? isNull(userNotificationsTable.readAt) : undefined,
  );

  const [rows, [totalRow]] = await Promise.all([
    db.select().from(userNotificationsTable).where(base)
      .orderBy(desc(userNotificationsTable.createdAt))
      .limit(limit).offset(offset),
    db.select({ total: count() }).from(userNotificationsTable).where(base),
  ]);

  const [unreadRow] = await db
    .select({ unread: count() })
    .from(userNotificationsTable)
    .where(and(eq(userNotificationsTable.userId, userId), isNull(userNotificationsTable.readAt)));

  paginated(res, rows, Number(totalRow!.total), page, limit, { unreadCount: Number(unreadRow!.unread) });
});

/* ------------------------------------------------------------------ */
/*  PATCH /me/notifications/:id/read                                   */
/* ------------------------------------------------------------------ */
router.patch("/notifications/:id/read", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(userNotificationsTable).where(eq(userNotificationsTable.id, id)).limit(1);
  if (!row || row.userId !== req.user!.id) notFound("Notification");
  await db.update(userNotificationsTable).set({ readAt: new Date() }).where(eq(userNotificationsTable.id, id));
  ok(res, null, "Marked as read");
});

/* ------------------------------------------------------------------ */
/*  POST /me/notifications/read-all                                    */
/* ------------------------------------------------------------------ */
router.post("/notifications/read-all", async (req, res) => {
  await db
    .update(userNotificationsTable)
    .set({ readAt: new Date() })
    .where(and(eq(userNotificationsTable.userId, req.user!.id), isNull(userNotificationsTable.readAt)));
  ok(res, null, "All notifications marked as read");
});

/* ------------------------------------------------------------------ */
/*  GET /me/referrals                                                   */
/* ------------------------------------------------------------------ */
router.get("/referrals", async (req, res) => {
  const [referrals, [totalRow]] = await Promise.all([
    db
      .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email, createdAt: usersTable.createdAt })
      .from(usersTable)
      .where(eq(usersTable.referredBy, req.user!.id))
      .orderBy(desc(usersTable.createdAt))
      .limit(50),
    db.select({ total: count() }).from(usersTable).where(eq(usersTable.referredBy, req.user!.id)),
  ]);

  ok(res, {
    referralCode: req.user!.referralCode,
    totalReferrals: Number(totalRow!.total),
    referrals,
  });
});

/* ------------------------------------------------------------------ */
/*  GET /me/api-keys                                                    */
/* ------------------------------------------------------------------ */
router.get("/api-keys", async (req, res) => {
  const rows = await db
    .select({ id: userApiKeysTable.id, name: userApiKeysTable.name, keyId: userApiKeysTable.keyId,
              secretPreview: userApiKeysTable.secretPreview, permissions: userApiKeysTable.permissions,
              status: userApiKeysTable.status, lastUsedAt: userApiKeysTable.lastUsedAt,
              expiresAt: userApiKeysTable.expiresAt, createdAt: userApiKeysTable.createdAt })
    .from(userApiKeysTable)
    .where(and(eq(userApiKeysTable.userId, req.user!.id), eq(userApiKeysTable.status, "active")))
    .orderBy(desc(userApiKeysTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  POST /me/api-keys                                                   */
/* ------------------------------------------------------------------ */
const createApiKeySchema = z.object({
  name: z.string().min(1).max(100),
  permissions: z.array(z.enum(["read", "trade", "withdraw"])).min(1),
  ipWhitelist: z.array(z.string()).optional(),
  expiresAt: z.string().datetime().optional(),
});

router.post("/api-keys", validateBody(createApiKeySchema), async (req, res) => {
  const { name, permissions, ipWhitelist, expiresAt } = req.body as z.infer<typeof createApiKeySchema>;
  const keyId = generateApiKeyId();
  const secret = generateApiSecret();
  const secretPreview = "..." + secret.slice(-4);

  const [row] = await db
    .insert(userApiKeysTable)
    .values({
      userId: req.user!.id,
      name,
      keyId,
      secretEncrypted: secret,
      secretPreview,
      permissions: JSON.stringify(permissions),
      ipWhitelist: ipWhitelist ? JSON.stringify(ipWhitelist) : null,
      expiresAt: expiresAt ? new Date(expiresAt) : null,
    })
    .returning();

  created(res, { ...row, secret }, "API key created. Save the secret — it won't be shown again.");
});

/* ------------------------------------------------------------------ */
/*  DELETE /me/api-keys/:keyId                                          */
/* ------------------------------------------------------------------ */
router.delete("/api-keys/:keyId", async (req, res) => {
  const keyId = req.params["keyId"]!;
  const [row] = await db
    .select()
    .from(userApiKeysTable)
    .where(and(eq(userApiKeysTable.keyId, keyId), eq(userApiKeysTable.userId, req.user!.id)))
    .limit(1);
  if (!row) notFound("API key");
  await db.update(userApiKeysTable).set({ status: "revoked" }).where(eq(userApiKeysTable.id, row.id));
  noContent(res);
});

/* ------------------------------------------------------------------ */
/*  GET /me/price-alerts                                                */
/* ------------------------------------------------------------------ */
router.get("/price-alerts", async (req, res) => {
  const rows = await db
    .select()
    .from(priceAlertsTable)
    .where(and(eq(priceAlertsTable.userId, req.user!.id), eq(priceAlertsTable.status, "active")))
    .orderBy(desc(priceAlertsTable.createdAt));
  ok(res, rows);
});

/* ------------------------------------------------------------------ */
/*  POST /me/price-alerts                                               */
/* ------------------------------------------------------------------ */
const createAlertSchema = z.object({
  coinSymbol: z.string().toUpperCase(),
  condition: z.enum(["above", "below"]),
  targetPrice: z.number().positive(),
  triggerOnce: z.boolean().default(true),
  note: z.string().max(200).optional(),
});

router.post("/price-alerts", validateBody(createAlertSchema), async (req, res) => {
  const data = req.body as z.infer<typeof createAlertSchema>;
  const [row] = await db
    .insert(priceAlertsTable)
    .values({ userId: req.user!.id, ...data, targetPrice: String(data.targetPrice) })
    .returning();
  created(res, row);
});

/* ------------------------------------------------------------------ */
/*  DELETE /me/price-alerts/:id                                         */
/* ------------------------------------------------------------------ */
router.delete("/price-alerts/:id", async (req, res) => {
  const id = Number(req.params["id"]);
  const [row] = await db.select().from(priceAlertsTable).where(eq(priceAlertsTable.id, id)).limit(1);
  if (!row || row.userId !== req.user!.id) notFound("Price alert");
  await db.update(priceAlertsTable).set({ status: "cancelled" }).where(eq(priceAlertsTable.id, id));
  noContent(res);
});

export default router;
