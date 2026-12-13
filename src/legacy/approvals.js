import { json } from './core.js';
import { sendFeishuMessage, getFeishuToken } from '../integrations/feishu.js';
import { buildApprovalCard, buildFinishedCard } from './cards.js';
const FEISHU_API = 'https://open.feishu.cn/open-apis';
export async function createApproval(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json(
      {
        error: 'Invalid JSON',
      },
      400,
    );
  }

  if (!body || typeof body !== 'object') {
    return json(
      {
        error: 'Expected a JSON object',
      },
      400,
    );
  }

  const { title, applicant } = body;

  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 100 ||
    typeof applicant !== 'string' ||
    !applicant.trim() ||
    applicant.length > 100
  ) {
    return json(
      {
        error: 'Invalid title or applicant',
      },
      400,
    );
  }

  if (!env.FEISHU_TEST_USER_ID) {
    return json(
      {
        error: 'FEISHU_TEST_USER_ID not configured',
      },
      500,
    );
  }

  const id = crypto.randomUUID();

  // 第一步：写入 D1
  await env.DB.prepare(
    `
    INSERT INTO approval_requests (
      id,
      title,
      applicant,
      approver_user_id,
      status
    )
    VALUES (?, ?, ?, ?, 'pending')
  `,
  )
    .bind(id, title.trim(), applicant.trim(), env.FEISHU_TEST_USER_ID)
    .run();

  try {
    // 第二步：发送交互式审批卡片
    const result = await sendFeishuMessage(
      env,
      'interactive',
      buildApprovalCard(id, title.trim(), applicant.trim()),
    );

    if (!result.success || !result.message_id) {
      throw new Error(`Feishu send failed: ${result.code} ${result.message}`);
    }

    // 第三步：保存飞书消息 ID
    await env.DB.prepare(
      `
      UPDATE approval_requests
      SET message_id = ?
      WHERE id = ?
    `,
    )
      .bind(result.message_id, id)
      .run();

    return json(
      {
        success: true,
        approval_id: id,
        status: 'pending',
        message_id: result.message_id,
      },
      201,
    );
  } catch (error) {
    console.error('Approval delivery failed:', error.message);

    await env.DB.prepare(
      `
      UPDATE approval_requests
      SET status = 'delivery_failed'
      WHERE id = ?
        AND status = 'pending'
    `,
    )
      .bind(id)
      .run();

    return json(
      {
        success: false,
        approval_id: id,
        status: 'delivery_failed',
        error: 'Failed to deliver approval card',
      },
      502,
    );
  }
}

// ==================== 查询审批单 ====================

export async function loadApproval(id, env) {
  return env.DB.prepare(
    `
    SELECT
      id,
      title,
      applicant,
      approver_user_id,
      status,
      message_id,
      created_at,
      decided_at
    FROM approval_requests
    WHERE id = ?
  `,
  )
    .bind(id)
    .first();
}

export async function getApproval(id, env) {
  const row = await loadApproval(id, env);

  if (!row) {
    return json(
      {
        error: 'Approval not found',
      },
      404,
    );
  }

  return json({
    success: true,
    data: row,
  });
}

export async function syncFinishedCard(id, env) {
  const approval = await loadApproval(id, env);

  if (!approval) {
    return json(
      {
        error: 'Approval not found',
      },
      404,
    );
  }

  if (!['approved', 'rejected'].includes(approval.status)) {
    return json(
      {
        error: 'Approval is not finished',
      },
      409,
    );
  }

  if (!approval.message_id) {
    return json(
      {
        error: 'Message ID not available',
      },
      409,
    );
  }

  const token = await getFeishuToken(env);

  const response = await fetch(
    `${FEISHU_API}/im/v1/messages/${encodeURIComponent(approval.message_id)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        content: JSON.stringify(buildFinishedCard(approval)),
      }),
    },
  );

  const data = await response.json();
  const success = response.ok && data.code === 0;

  return json(
    {
      success,
      approval_id: id,
      status: approval.status,
      code: data.code ?? null,
      message: data.msg ?? '',
    },
    success ? 200 : 502,
  );
}
