import type { Request, Response, NextFunction } from "express";

const ADMIN_ROLES = ["admin", "superadmin"] as const;

export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const user = req.user;
  if (!user) {
    res
      .status(401)
      .json({ success: false, error: "UNAUTHORIZED", message: "Authentication required" });
    return;
  }

  if (!ADMIN_ROLES.includes(user.role as (typeof ADMIN_ROLES)[number])) {
    res
      .status(403)
      .json({ success: false, error: "FORBIDDEN", message: "Admin access required" });
    return;
  }

  next();
}

export function requireSuperAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const user = req.user;
  if (!user) {
    res
      .status(401)
      .json({ success: false, error: "UNAUTHORIZED", message: "Authentication required" });
    return;
  }

  if (user.role !== "superadmin") {
    res
      .status(403)
      .json({ success: false, error: "FORBIDDEN", message: "Super-admin access required" });
    return;
  }

  next();
}
