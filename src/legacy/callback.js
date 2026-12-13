import { json } from './core.js';
import { decryptFeishu } from '../integrations/feishu.js';
import { loadApproval } from './approvals.js';
import { buildFinishedCard } from './cards.js';
export function toast(type, content) {
  return json({
    toast: {
      type,
      content,
    },
  });
}

// ==================== 飞书审批回调 ====================

export async function handleFeishuCallback(request, env) {
  if (!env.FEISHU_VERIFICATION_TOKEN || !env.FEISHU_ENCRYPT_KEY) {
    return json(
      {
        error: 'Feishu callback secrets not configured',
      },
      503,
    );
  }

  let payload;

  try {
    const raw = await request.json();

    // 当前使用飞书加密回调
    if (typeof raw?.encrypt !== 'string') {
      return json(
        {
          error: 'Encrypted callback required',
        },
        403,
      );
    }

    payload = await decryptFeishu(raw.encrypt, env.FEISHU_ENCRYPT_KEY);
  } catch (error) {
    console.error('Callback decryption failed:', error.message);

    return json(
      {
        error: 'Invalid encrypted callback',
      },
      400,
    );
  }

  // 1. 飞书回调地址验证
  if (payload.type === 'url_verification') {
    if (payload.token !== env.FEISHU_VERIFICATION_TOKEN || typeof payload.challenge !== 'string') {
      return json(
        {
          error: 'Invalid verification token',
        },
        403,
      );
    }

    return json({
      challenge: payload.challenge,
    });
  }

  const header = payload.header || {};
  const event = payload.event || {};

  // 2. 验证回调身份
  if (header.token !== env.FEISHU_VERIFICATION_TOKEN || header.app_id !== env.FEISHU_APP_ID) {
    return json(
      {
        error: 'Invalid Feishu callback identity',
      },
      403,
    );
  }

  // 3. 只处理新版卡片回调
  if (header.event_type !== 'card.action.trigger') {
    return json({});
  }

  // 4. 解析按钮操作
  const approvalId = event.action?.value?.approval_id;
  const decision = event.action?.value?.decision;
  const operatorId = event.operator?.user_id;
  const callbackMessageId = event.context?.open_message_id;

  if (
    typeof approvalId !== 'string' ||
    !['approve', 'reject'].includes(decision) ||
    typeof operatorId !== 'string'
  ) {
    return toast('error', '无法识别审批操作或审批人');
  }

  // 5. 查询审批记录
  const approval = await loadApproval(approvalId, env);

  if (!approval) {
    return toast('error', '审批单不存在');
  }

  // 6. 验证操作人
  if (operatorId !== approval.approver_user_id) {
    return toast('error', '你没有审批权限');
  }

  // 7. 检查飞书消息
  if (!approval.message_id) {
    return toast('error', '审批消息尚未准备完成');
  }

  if (callbackMessageId && callbackMessageId !== approval.message_id) {
    return toast('error', '审批卡片不匹配');
  }

  // 8. 确定审批结果
  const nextStatus = decision === 'approve' ? 'approved' : 'rejected';

  // 9. 更新 D1
  // WHERE status = pending 确保幂等
  const update = await env.DB.prepare(
    `
    UPDATE approval_requests
    SET
      status = ?,
      decided_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND status = 'pending'
      AND approver_user_id = ?
      AND message_id IS NOT NULL
  `,
  )
    .bind(nextStatus, approvalId, operatorId)
    .run();

  // 10. 重新读取数据库最终状态
  const latest = await loadApproval(approvalId, env);

  if (!latest || !['approved', 'rejected'].includes(latest.status)) {
    return toast('error', '审批尚未完成，请重试');
  }

  const firstDecision = update.meta?.changes === 1;

  console.log('[approval.callback]', {
    id: approvalId,
    status: latest.status,
    firstDecision,
  });

  // 11. 核心改动：即时更新飞书卡片
  //
  // 不再只返回 Toast
  // 而是同时返回新的完整卡片
  //
  // 飞书接收后，将原有卡片替换为
  // 绿色「审批已通过」或红色「审批已驳回」
  // 并移除同意、驳回按钮

  return json({
    toast: {
      type: firstDecision ? 'success' : 'info',
      content: firstDecision
        ? latest.status === 'approved'
          ? '审批已通过'
          : '审批已驳回'
        : '该审批单已处理，状态已同步',
    },

    card: {
      type: 'raw',
      data: buildFinishedCard(latest),
    },
  });
}
