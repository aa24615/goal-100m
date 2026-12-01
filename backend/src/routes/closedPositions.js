// 清仓分析接口：只服务「我的持仓」页，不参与复盘中心的周期筛选。
// 与 /portfolio 同前缀但路径更长，Express 精确匹配，互不干扰。

import express from 'express';
import { authMiddleware } from '../auth.js';
import { asyncHandler } from '../middleware.js';
import { getClosedPositions } from '../services/closedPositionService.js';

const router = express.Router();

router.get(
  '/portfolio/closed-positions',
  authMiddleware,
  asyncHandler(async (req, res) => {
    res.json(await getClosedPositions(req.userId));
  })
);

export default router;
