import { eq, and, gt } from "drizzle-orm";
import { db, sessionsTable, usersTable } from "@workspace/db";
import type { Request, Response, NextFunction } from "express";

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res
      .status(401)
      .json({ success: false, error: "UNAUTHORIZED", message: "Missing auth token" });
    return;
  }

  const token = header.slice(7);

  try {
    const rows = await db
      .select({ user: usersTable })
      .from(sessionsTable)
      .innerJoin(usersTable, eq(sessionsTable.userId, usersTable.id))
      .where(
        and(
          eq(sessionsTable.token, token),
          gt(sessionsTable.expiresAt, new Date()),
        ),
      )
      .limit(1);

    const row = rows[0];

    if (!row) {
      res
        .status(401)
        .json({ success: false, error: "UNAUTHORIZED", message: "Invalid or expired token" });
      return;
    }

    if (row.user.status !== "active") {
      res
        .status(403)
        .json({ success: false, error: "ACCOUNT_SUSPENDED", message: "Account is suspended" });
      return;
    }

    req.user = row.user;
    next();
  } catch (err) {
    next(err);
  }
}

export function optionalAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    next();
    return;
  }

  requireAuth(req, res, next);
}
