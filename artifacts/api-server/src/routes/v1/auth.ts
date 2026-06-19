import { Router } from "express";
import { z } from "zod/v4";
import { eq, and, gt, isNull } from "drizzle-orm";
import {
  db,
  usersTable,
  sessionsTable,
  otpCodesTable,
  loginLogsTable,
} from "@workspace/db";
import { hashPassword, verifyPassword } from "../../lib/hash";
import {
  generateSessionToken,
  generateOtpCode,
  generateUid,
  generateReferralCode,
} from "../../lib/token";
import {
  ok,
  created,
  badRequest,
  unauthorized,
  conflict,
} from "../../lib/response";
import { validateBody } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth";

const router = Router();

/* ------------------------------------------------------------------ */
/*  POST /auth/register                                                 */
/* ------------------------------------------------------------------ */
const registerSchema = z.object({
  email: z.string().email(),
  phone: z.string().min(10).max(15).optional(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(100),
  referralCode: z.string().optional(),
});

router.post(
  "/register",
  validateBody(registerSchema),
  async (req, res) => {
    const { email, phone, password, name, referralCode } = req.body as z.infer<typeof registerSchema>;
    const normalEmail = email.toLowerCase();

    const existing = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, normalEmail))
      .limit(1);
    if (existing.length > 0) conflict("Email already registered");

    if (phone) {
      const existingPhone = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.phone, phone))
        .limit(1);
      if (existingPhone.length > 0) conflict("Phone number already registered");
    }

    let referredBy: number | undefined;
    if (referralCode) {
      const ref = await db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(eq(usersTable.referralCode, referralCode))
        .limit(1);
      if (ref[0]) referredBy = ref[0].id;
    }

    const passwordHash = await hashPassword(password);
    const uid = generateUid();
    const myReferralCode = generateReferralCode();

    const [user] = await db
      .insert(usersTable)
      .values({ email: normalEmail, phone, passwordHash, name, uid, referralCode: myReferralCode, referredBy })
      .returning();

    const token = generateSessionToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await db.insert(sessionsTable).values({
      userId: user!.id,
      token,
      ip: req.ip,
      userAgent: req.headers["user-agent"],
      expiresAt,
    });

    const { passwordHash: _ph, pinHash: _pi, ...safeUser } = user!;
    created(res, { user: safeUser, token }, "Registration successful");
  },
);

/* ------------------------------------------------------------------ */
/*  POST /auth/login                                                    */
/* ------------------------------------------------------------------ */
const loginSchema = z.object({
  email: z.string().optional(),
  phone: z.string().optional(),
  password: z.string(),
});

router.post(
  "/login",
  validateBody(loginSchema),
  async (req, res) => {
    const { email, phone, password } = req.body as z.infer<typeof loginSchema>;
    if (!email && !phone) badRequest("Email or phone required");

    const condition = email
      ? eq(usersTable.email, email.toLowerCase())
      : eq(usersTable.phone, phone!);

    const users = await db.select().from(usersTable).where(condition).limit(1);
    const user = users[0];

    const base = { email: email ?? phone, ip: req.ip, userAgent: req.headers["user-agent"] };

    if (!user) {
      await db.insert(loginLogsTable).values({ ...base, success: "false", reason: "user_not_found" });
      unauthorized("Invalid credentials");
    }

    const valid = await verifyPassword(password, user!.passwordHash);
    if (!valid) {
      await db.insert(loginLogsTable).values({ ...base, userId: user!.id, success: "false", reason: "wrong_password" });
      unauthorized("Invalid credentials");
    }

    if (user!.status !== "active") {
      await db.insert(loginLogsTable).values({ ...base, userId: user!.id, success: "false", reason: "account_suspended" });
      unauthorized("Account is suspended");
    }

    await db.insert(loginLogsTable).values({ ...base, userId: user!.id, success: "true" });

    const token = generateSessionToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await Promise.all([
      db.insert(sessionsTable).values({
        userId: user!.id,
        token,
        ip: req.ip,
        userAgent: req.headers["user-agent"],
        expiresAt,
      }),
      db.update(usersTable).set({ lastLoginAt: new Date() }).where(eq(usersTable.id, user!.id)),
    ]);

    const { passwordHash: _ph, pinHash: _pi, ...safeUser } = user!;
    ok(res, { user: safeUser, token });
  },
);

/* ------------------------------------------------------------------ */
/*  POST /auth/logout                                                   */
/* ------------------------------------------------------------------ */
router.post("/logout", requireAuth, async (req, res) => {
  const token = req.headers.authorization!.slice(7);
  await db.delete(sessionsTable).where(eq(sessionsTable.token, token));
  ok(res, null, "Logged out successfully");
});

/* ------------------------------------------------------------------ */
/*  POST /auth/send-otp                                                 */
/* ------------------------------------------------------------------ */
const sendOtpSchema = z.object({
  channel: z.enum(["email", "phone"]),
  purpose: z.enum(["verify_email", "verify_phone", "reset_password", "withdraw"]),
  recipient: z.string(),
});

router.post("/send-otp", validateBody(sendOtpSchema), async (req, res) => {
  const { channel, purpose, recipient } = req.body as z.infer<typeof sendOtpSchema>;
  const code = generateOtpCode(6);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await db
    .delete(otpCodesTable)
    .where(and(eq(otpCodesTable.recipient, recipient), eq(otpCodesTable.purpose, purpose)));

  await db.insert(otpCodesTable).values({ channel, purpose, recipient, code, expiresAt });

  const devData = process.env.NODE_ENV !== "production" ? { code } : {};
  ok(res, { message: `OTP sent via ${channel}`, ...devData });
});

/* ------------------------------------------------------------------ */
/*  POST /auth/verify-otp                                               */
/* ------------------------------------------------------------------ */
const verifyOtpSchema = z.object({
  recipient: z.string(),
  purpose: z.enum(["verify_email", "verify_phone", "reset_password", "withdraw"]),
  code: z.string().length(6),
});

router.post("/verify-otp", validateBody(verifyOtpSchema), async (req, res) => {
  const { recipient, purpose, code } = req.body as z.infer<typeof verifyOtpSchema>;

  const otps = await db
    .select()
    .from(otpCodesTable)
    .where(
      and(
        eq(otpCodesTable.recipient, recipient),
        eq(otpCodesTable.purpose, purpose),
        gt(otpCodesTable.expiresAt, new Date()),
        isNull(otpCodesTable.verifiedAt),
      ),
    )
    .limit(1);

  const otp = otps[0];
  if (!otp) badRequest("OTP expired or not found", "OTP_NOT_FOUND");

  if (otp!.code !== code) {
    await db.update(otpCodesTable).set({ attempts: otp!.attempts + 1 }).where(eq(otpCodesTable.id, otp!.id));
    badRequest("Invalid OTP code", "INVALID_OTP");
  }

  await db.update(otpCodesTable).set({ verifiedAt: new Date() }).where(eq(otpCodesTable.id, otp!.id));

  if (purpose === "verify_email") {
    await db.update(usersTable).set({ emailVerified: true }).where(eq(usersTable.email, recipient));
  } else if (purpose === "verify_phone") {
    await db.update(usersTable).set({ phoneVerified: true }).where(eq(usersTable.phone, recipient));
  }

  ok(res, { verified: true });
});

/* ------------------------------------------------------------------ */
/*  POST /auth/forgot-password                                          */
/* ------------------------------------------------------------------ */
const forgotPasswordSchema = z.object({ email: z.string().email() });

router.post("/forgot-password", validateBody(forgotPasswordSchema), async (req, res) => {
  const { email } = req.body as z.infer<typeof forgotPasswordSchema>;
  const normalEmail = email.toLowerCase();
  const code = generateOtpCode(6);
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

  const users = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, normalEmail)).limit(1);

  if (users[0]) {
    await db.insert(otpCodesTable).values({
      userId: users[0].id,
      channel: "email",
      purpose: "reset_password",
      recipient: normalEmail,
      code,
      expiresAt,
    });
  }

  const devData = process.env.NODE_ENV !== "production" && users[0] ? { code } : {};
  ok(res, { message: "If the email exists, a reset code has been sent", ...devData });
});

/* ------------------------------------------------------------------ */
/*  POST /auth/reset-password                                           */
/* ------------------------------------------------------------------ */
const resetPasswordSchema = z.object({
  email: z.string().email(),
  code: z.string().length(6),
  newPassword: z.string().min(8).max(128),
});

router.post("/reset-password", validateBody(resetPasswordSchema), async (req, res) => {
  const { email, code, newPassword } = req.body as z.infer<typeof resetPasswordSchema>;
  const normalEmail = email.toLowerCase();

  const otps = await db
    .select()
    .from(otpCodesTable)
    .where(
      and(
        eq(otpCodesTable.recipient, normalEmail),
        eq(otpCodesTable.purpose, "reset_password"),
        gt(otpCodesTable.expiresAt, new Date()),
        isNull(otpCodesTable.verifiedAt),
      ),
    )
    .limit(1);

  const otp = otps[0];
  if (!otp || otp.code !== code) badRequest("Invalid or expired reset code", "INVALID_RESET_CODE");

  const passwordHash = await hashPassword(newPassword);

  await Promise.all([
    db.update(usersTable).set({ passwordHash }).where(eq(usersTable.email, normalEmail)),
    db.update(otpCodesTable).set({ verifiedAt: new Date() }).where(eq(otpCodesTable.id, otp!.id)),
    db.delete(sessionsTable).where(eq(sessionsTable.userId, otp!.userId!)),
  ]);

  ok(res, null, "Password reset successfully");
});

export default router;
