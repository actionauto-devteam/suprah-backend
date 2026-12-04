import { NextFunction, Request, Response, Router } from "express";
import auth from "../middleware/auth.middleware";
import crmAuth from "../middleware/crmAuth.middleware";
import { userActivityLog } from "../services/userActivityLog.service";

const router = Router();

const identify = (req: Request, res: Response, next: NextFunction) => {
  if (!userActivityLog.isEnabled()) {
    res.status(204).end();
    return;
  }
  auth()(req, res, (authError?: unknown) => {
    if (!authError) return next();
    crmAuth()(req, res, (crmError?: unknown) => {
      if (!crmError) return next();
      res.status(204).end();
    });
  });
};

router.post("/page-view", identify, (_req: Request, res: Response) => {
  res.status(204).end();
});

export default router;
