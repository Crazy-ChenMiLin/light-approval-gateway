import { getFeishuToken } from './feishu.js';
const safe = (value) =>
  String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_\[\]<>]/g, '');
const renderField = (key, value, nowpay) => {
  if (nowpay && ['post_url', 'attachment_url'].includes(key)) {
    try {
      const link = new URL(String(value));
      if (['https:', 'http:'].includes(link.protocol)) {
        const href = link.href.replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'));
        return `[${key === 'attachment_url' ? '打开附件' : '打开知文'}](${href})`;
      }
    } catch {
      // Keep invalid links visible as plain text.
    }
  }
  const length = key === 'apply_reason' && nowpay ? 500 : 180;
  return safe(value).slice(0, length) + (String(value).length > length ? '…' : '');
};
export function workflowCard(row, step, finished = false, nowpayTemplateSlug) {
  const config = JSON.parse(row.snapshot),
    fields = JSON.parse(row.fields);
  const isNowpay = nowpayTemplateSlug === row.template_slug;
  const elements = [
    {
      tag: 'markdown',
      content:
        `**申请人：** ${safe(row.applicant_name)}\n**模板：** ${safe(config.name)}\n**环节：** 第 ${step.position} / ${config.approvers.length} 位 · ${safe(step.approver_name)}\n` +
        config.fields
          .filter((f) => fields[f.key] !== undefined)
          .map((f) => `**${safe(f.label)}：** ${renderField(f.key, fields[f.key], isNowpay)}`)
          .join('\n') +
        `\n**申请单号：** ${row.id}`,
    },
  ];
  if (!finished) {
    const buttons = [];
    for (const [value, label, type] of [
      ['approve', '同意', 'primary'],
      ['reject', '驳回', 'danger'],
    ])
      buttons.push({
        tag: 'button',
        text: { tag: 'plain_text', content: label },
        type,
        behaviors: [
          {
            type: 'callback',
            value: { workflow_id: row.id, step: step.position, decision: value },
          },
        ],
      });
    const finalStep = step.position === config.approvers.length;
    if (isNowpay) {
      // 仅最后一步保留「即刻收商品 ID」输入（同意时的必需业务参数）；
      // 驳回原因输入框已按需求移除——驳回原因在网关列表页可见即可。
      const inputFields = finalStep
        ? [
            {
              tag: 'input',
              name: 'nowpayProductId',
              label: { tag: 'plain_text', content: '即刻收商品 ID' },
              max_length: 128,
            },
          ]
        : [];
      // 表单容器内的按钮必须是标准 form_submit 按钮：不能带 behaviors（与回调行为冲突，
      // 飞书会报 230099/300123 "no submit button in the form container"）；
      // 审批上下文放按钮的 value 字段，回调时通过 event.action.value 原样带回。
      const formButtons = [
        { label: '同意', type: 'primary', decision: 'approve', name: 'approve' },
        { label: '驳回', type: 'danger', decision: 'reject', name: 'reject' },
      ];
      elements.push({
        tag: 'form',
        name: 'listingDecision',
        elements: [
          ...inputFields,
          ...formButtons.map((button) => ({
            tag: 'button',
            text: { tag: 'plain_text', content: button.label },
            type: button.type,
            name: button.name,
            action_type: 'form_submit',
            value: {
              workflow_id: row.id,
              step: step.position,
              decision: button.decision,
            },
          })),
        ],
      });
    } else {
      elements.push(...buttons);
    }
  } else
    elements.push({
      tag: 'markdown',
      content: `**此环节：** ${step.status === 'approved' ? '已同意' : '已驳回'}\n**整笔申请：** ${row.status === 'pending' ? '已转交下一位审批人' : row.status === 'approved' ? '全部审批通过' : '审批已驳回'}`,
    });
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: {
        tag: 'plain_text',
        content: finished
          ? '审批环节已处理'
          : nowpayTemplateSlug === row.template_slug
            ? '知文收费申请'
            : '权限申请 · 等待你审批',
      },
      template: finished ? (step.status === 'approved' ? 'green' : 'red') : 'blue',
    },
    body: { elements },
  };
}
export async function deliverCard(env, row, step, uuid) {
  const token = await getFeishuToken(env);
  const response = await fetch(
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=user_id',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        receive_id: step.approver_id,
        msg_type: 'interactive',
        content: JSON.stringify(workflowCard(row, step, false, env.NOWPAY_APPROVAL_TEMPLATE_SLUG)),
        uuid,
      }),
    },
  );
  const data = await response.json();
  if (!response.ok || data.code !== 0 || !data.data?.message_id)
    throw Error(
      `飞书通知失败 code=${data.code ?? response.status} msg=${data.msg ?? 'no message_id'}（审批人 ${step.approver_id}）`,
    );
  return data.data.message_id;
}
