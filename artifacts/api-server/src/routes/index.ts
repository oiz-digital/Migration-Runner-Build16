import { Router, type IRouter } from "express";
import healthRouter from "./health";
import v1Router from "./v1/index";

const router: IRouter = Router();

/* /api/healthz — legacy health check (backward compat) */
router.use(healthRouter);

/* /api/v1/ — all versioned endpoints */
router.use("/v1", v1Router);

export default router;
