import {json,isAdmin} from "./core.js";
import {getFeishuToken,sendFeishuMessage} from "../integrations/feishu.js";
import {createApproval,getApproval,syncFinishedCard} from "./approvals.js";
import {handleFeishuCallback} from "./callback.js";
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      // 1. 健康检查
      if (
        request.method === "GET" &&
        url.pathname === "/api/health"
      ) {
        const row = await env.DB
          .prepare("SELECT 1 AS connected")
          .first();

        return json({
          worker: "ok",
          database: row?.connected === 1
            ? "connected"
            : "error"
        });
      }

      // 2. 飞书回调必须在管理员鉴权之前
      if (
        request.method === "POST" &&
        url.pathname === "/api/feishu/callback"
      ) {
        const start = Date.now();

        const response = await handleFeishuCallback(
          request,
          env
        );

        console.log("[feishu.callback]", {
          status: response.status,
          duration_ms: Date.now() - start
        });

        return response;
      }

      // 3. 管理员鉴权
      if (!isAdmin(request, env)) {
        return json({
          error: "Unauthorized"
        }, 401);
      }

      // 4. 测试飞书身份认证
      if (
        request.method === "POST" &&
        url.pathname === "/api/test/feishu"
      ) {
        await getFeishuToken(env);

        return json({
          success: true,
          message: "Feishu authentication succeeded"
        });
      }

      // 5. 测试发送普通消息
      if (
        request.method === "POST" &&
        url.pathname === "/api/test/send"
      ) {
        const result = await sendFeishuMessage(
          env,
          "text",
          {
            text: "Cloudflare Worker 飞书消息测试成功！"
          }
        );

        return json(
          result,
          result.success ? 200 : 502
        );
      }

      // 6. 创建审批
      if (
        request.method === "POST" &&
        url.pathname === "/api/approvals"
      ) {
        return await createApproval(request, env);
      }

      // 7. 查询审批状态
      const match = url.pathname.match(
        /^\/api\/approvals\/([a-f0-9-]{36})$/
      );

      if (
        request.method === "GET" &&
        match
      ) {
        return await getApproval(match[1], env);
      }

      // 8. 主动同步已完成的飞书卡片
      const syncMatch = url.pathname.match(
        /^\/api\/approvals\/([a-f0-9-]{36})\/sync-card$/
      );

      if (
        request.method === "POST" &&
        syncMatch
      ) {
        return await syncFinishedCard(
          syncMatch[1],
          env
        );
      }

      return json({
        error: "Not Found"
      }, 404);

    } catch (error) {
      console.error(
        "Worker error:",
        error?.message || String(error)
      );

      return json({
        error: "Internal Server Error"
      }, 500);
    }
  }
};
