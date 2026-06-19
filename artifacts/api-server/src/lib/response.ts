import type { Response } from "express";

export function ok<T>(res: Response, data: T, message?: string) {
  res.json({ success: true, data, ...(message ? { message } : {}) });
}

export function created<T>(res: Response, data: T, message?: string) {
  res.status(201).json({ success: true, data, ...(message ? { message } : {}) });
}

export function noContent(res: Response) {
  res.status(204).end();
}

export function paginated<T>(
  res: Response,
  data: T[],
  total: number,
  page: number,
  limit: number,
  extra?: Record<string, unknown>,
) {
  res.json({
    success: true,
    data,
    pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    ...extra,
  });
}

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function badRequest(message: string, code = "BAD_REQUEST"): never {
  throw new ApiError(400, code, message);
}

export function unauthorized(message = "Unauthorized"): never {
  throw new ApiError(401, "UNAUTHORIZED", message);
}

export function forbidden(message = "Forbidden"): never {
  throw new ApiError(403, "FORBIDDEN", message);
}

export function notFound(resource = "Resource"): never {
  throw new ApiError(404, "NOT_FOUND", `${resource} not found`);
}

export function conflict(message: string): never {
  throw new ApiError(409, "CONFLICT", message);
}

export function tooManyRequests(message = "Too many requests"): never {
  throw new ApiError(429, "TOO_MANY_REQUESTS", message);
}
