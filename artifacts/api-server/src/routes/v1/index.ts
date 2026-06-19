import { Router } from "express";
import authRouter from "./auth";
import meRouter from "./me";
import marketRouter from "./market";
import tradeRouter from "./trade";
import walletRouter from "./wallet";
import earnRouter from "./earn";
import aiTradingRouter from "./ai-trading";
import p2pRouter from "./p2p";
import adminRouter from "./admin";
import { ok } from "../../lib/response";

const v1Router = Router();

/* ── Health ──────────────────────────────────────────────────────── */
v1Router.get("/healthz", (_req, res) => {
  ok(res, { status: "ok", version: "v1" });
});

/* ── Auth ────────────────────────────────────────────────────────── */
v1Router.use("/auth", authRouter);

/* ── Authenticated user profile ──────────────────────────────────── */
v1Router.use("/me", meRouter);

/* ── Public market data ──────────────────────────────────────────── */
v1Router.use("/market", marketRouter);

/* ── Trading ─────────────────────────────────────────────────────── */
v1Router.use("/trade", tradeRouter);

/* ── Wallets & transactions ──────────────────────────────────────── */
v1Router.use("/wallet", walletRouter);

/* ── Earn products ───────────────────────────────────────────────── */
v1Router.use("/earn", earnRouter);

/* ── AI Trading ──────────────────────────────────────────────────── */
v1Router.use("/ai-trading", aiTradingRouter);

/* ── P2P ─────────────────────────────────────────────────────────── */
v1Router.use("/p2p", p2pRouter);

/* ── Admin ───────────────────────────────────────────────────────── */
v1Router.use("/admin", adminRouter);

export default v1Router;
