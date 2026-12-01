"use strict";
// 公开只读：/api/health（docker healthcheck 依赖）/ /api/status
const { sendJSON } = require("../middleware");
const { PROTOCOLS, brandOf } = require("../../lib/config");

function register(router, ctx) {
  // P8.104：网页语音输入单次录音最长时间（config.asr.max_record_seconds，5-1800 夹紧，缺省 1800）
  const asrMaxRecordS = () => {
    const a = (ctx.config || {}).asr || {};
    const n = parseInt(a.max_record_seconds, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 5), 1800) : 1800;
  };
  router.exact("GET", "/api/health", (req, res) => {
    sendJSON(res, 200, {
      ok: true,
      uptime_s: Math.round(process.uptime()),
      sessions: ctx.manager.list().length,
      active_qa: ctx.manager.activeIds(),
      sse_clients: ctx.bus.size(),
      protocols: PROTOCOLS,
      asr_configured: Boolean(String(((ctx.config || {}).asr || {}).url || "").trim())
    });
    return Promise.resolve();
  });
  router.exact("GET", "/api/status", (req, res) => {
    sendJSON(res, 200, {
      ok: true,
      allow_anonymous: ctx.auth.allowAnonymous(),
      admin_set: ctx.auth.adminEnabled(),
      asr_max_record_s: asrMaxRecordS(),
      brand: brandOf(ctx.config) // P8.115：系统品牌（title/subtitle；空 = 默认），首屏/工作区/登录页/控制台全局展示
    });
    return Promise.resolve();
  });
}
module.exports = { register };
