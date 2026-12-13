export function cardText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ');
}

// ==================== 待审批卡片 ====================

export function buildApprovalCard(id, title, applicant) {
  return {
    schema: '2.0',

    config: {
      update_multi: true,
    },

    header: {
      title: {
        tag: 'plain_text',
        content: '审批申请通知',
      },
      template: 'blue',
    },

    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            `**审批标题：** ${cardText(title)}\n` +
            `**申请人：** ${cardText(applicant)}\n` +
            `**审批单号：** ${id}\n` +
            '**当前状态：** 待审批',
        },
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: '同意',
          },
          type: 'primary',
          behaviors: [
            {
              type: 'callback',
              value: {
                approval_id: id,
                decision: 'approve',
              },
            },
          ],
        },
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: '驳回',
          },
          type: 'danger',
          behaviors: [
            {
              type: 'callback',
              value: {
                approval_id: id,
                decision: 'reject',
              },
            },
          ],
        },
      ],
    },
  };
}

// ==================== 审批完成卡片 ====================

// 关键新增：审批完成后不再提供操作按钮
export function buildFinishedCard(approval) {
  const approved = approval.status === 'approved';

  return {
    schema: '2.0',

    config: {
      update_multi: true,
    },

    header: {
      title: {
        tag: 'plain_text',
        content: approved ? '审批已通过' : '审批已驳回',
      },
      template: approved ? 'green' : 'red',
    },

    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            `**审批标题：** ${cardText(approval.title)}\n` +
            `**申请人：** ${cardText(approval.applicant)}\n` +
            `**审批单号：** ${approval.id}\n` +
            `**审批结果：** ${approved ? '✅ 已通过' : '❌ 已驳回'}\n` +
            `**处理时间：** ${approval.decided_at || '已处理'}`,
        },
      ],
    },
  };
}
