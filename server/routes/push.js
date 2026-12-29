"use strict";
// /api/push：EchoScribe 推送接口（兼容性红线：只带 token 必须可用）
// 请求体 = { token, session_id?, text }（可携带 EchoScribe body 的其他字段）。
// token 定位会话；带 session_id 时校验一致。默认 202 异步；?sync=true 阻塞（默认 28s，?timeout_s=1-120 可调）。
// P8.117：sync 成功响应追加耗时字段（started_at/first_token_at/finished_at/reply_s/duration_s，
// 口径与 done 事件/历史一致），供三方回复时长接口自动化测试直接断言。
const { sendJSON, parseJSONBody, withTimeout } = require("../middleware");
const { QaError } = require("../../lib/sse");
const { durationS, replyS } = require("../../lib/qa_runner");

const SYNC_TIMEOUT_DEFAULT = 28; // 秒（EchoScribe 既有契约，缺省不变）
const SYNC_TIMEOUT_MAX = 120; // 秒上限（协议块间空闲 60s，120s 覆盖慢链路）

// P8.117：?timeout_s= 整数 1-120，缺省 28；非法 → null（调用方回 400）
function parseTimeoutS(urlObj) {
  const raw = urlObj.searchParams.get("timeout_s");
  if (raw === null) return SYNC_TIMEOUT_DEFAULT;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  if (n < 1 || n > SYNC_TIMEOUT_MAX) return null;
  return n;
}

function register(router, ctx) {
  router.exact("POST", "/api/push", async (req, res, ctx_, urlObj) => {
    let body;
    try { body = await parseJSONBody(req); }
    catch (e) { return sendJSON(res, 400, { ok: false, detail: e.__badBody ? e.message : String(e.message || e) }); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return sendJSON(res, 400, { ok: false, detail: "请求体必须是 JSON 对象" });
    }
    // 推送鉴权 = 会话推送 token 本身（48 位随机高熵凭证，持有即授权），
    // 无需再叠加访问码：EchoScribe 请求体已配好 token，访问码失效/换码不影响推送。
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token) return sendJSON(res, 401, { ok: false, detail: "token 必填" });
    const session = ctx.manager.byToken(token);
    if (!session) return sendJSON(res, 401, { ok: false, detail: "token 未知" });
    const sidIn = typeof body.session_id === "string" ? body.session_id.trim() : "";
    if (sidIn && sidIn !== session.id) {
      return sendJSON(res, 400, { ok: false, detail: "session_id 与 token 不匹配" });
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return sendJSON(res, 400, { ok: false, detail: "text 为空" });
    // P8.117：timeout_s 前置校验（非法值在发起问答前拒绝，不产生在途记录）
    const timeoutS = parseTimeoutS(urlObj);
    if (timeoutS === null) return sendJSON(res, 400, { ok: false, detail: "timeout_s 须为 1-120 的整数" });
    const protocol = session.protocol;

    let started;
    try {
      started = ctx.manager.runnerFor(session).start({
        question: text,
        source: "push",
        context: typeof body.context === "string" ? body.context : "",
        newSession: !session.continue_session
      });
    } catch (e) {
      return sendJSON(res, 400, { ok: false, detail: e instanceof QaError ? e.detail : String(e.message || e) });
    }

    if (urlObj.searchParams.get("sync") !== "true") {
      return sendJSON(res, 202, { ok: true, accepted: true, qa_id: started.id, session_id: session.id, protocol });
    }

    const result = await withTimeout(started.promise, timeoutS * 1000, () => null);
    if (result === null) {
      // P8.117：超时窗口可配（缺省 28s 语义不变）；问答仍在后台执行，终值可经控制台历史核对
      return sendJSON(res, 200, {
        ok: false, detail: "等待超时（" + timeoutS + "s）", answer: "",
        qa_id: started.id, session_id: session.id, timeout_s: timeoutS
      });
    }
    if (result.__error) {
      return sendJSON(res, 500, { ok: false, detail: String(result.__error.message || result.__error) });
    }
    // P8.117：sync 响应追加服务端耗时度量（reply_s = 首包耗时 / duration_s = 总耗时；
    // 无首包或不可算 = null；口径与 SSE done 事件、GET /api/history 完全一致）
    return sendJSON(res, 200, {
      ok: result.ok, detail: result.detail, answer: result.answer,
      qa_id: result.id, session_id: session.id,
      started_at: result.started_at || null,
      first_token_at: result.first_token_at || null,
      finished_at: result.finished_at || null,
      reply_s: replyS(result), duration_s: durationS(result)
    });
  });
}
module.exports = { register };
