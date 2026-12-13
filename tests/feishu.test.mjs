import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import approval from '../worker.js';
import { workflowCard } from '../src/integrations/workflow-cards.js';

test('the fee approval card shows the reason and preserves the attachment URL', () => {
  const attachment = 'https://oss.example/posts/41/sale-attachments/hello_world.txt';
  const reason = '整理原始材料后复核数据';
  const card = workflowCard(
    {
      id: 'request-1',
      template_slug: 'post-sale',
      applicant_name: '作者',
      snapshot: JSON.stringify({
        name: '知文收费',
        approvers: [{}],
        fields: [
          { key: 'apply_reason', label: '申请理由' },
          { key: 'attachment_url', label: '审批附件' },
        ],
      }),
      fields: JSON.stringify({ apply_reason: reason, attachment_url: attachment }),
    },
    { position: 1, approver_name: '审批人' },
    false,
    'post-sale',
  );
  assert(card.body.elements[0].content.includes(reason));
  assert(card.body.elements[0].content.includes(`[打开附件](${attachment})`));
});

async function callback(env, id, step, actor, message, decision = 'approve', formValue) {
  const data = {
    header: {
      token: env.FEISHU_VERIFICATION_TOKEN,
      app_id: env.FEISHU_APP_ID,
      event_type: 'card.action.trigger',
    },
    event: {
      action: { value: { workflow_id: id, step, decision }, form_value: formValue },
      operator: { user_id: actor },
      context: { open_message_id: message },
    },
  };
  const raw = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(env.FEISHU_ENCRYPT_KEY),
  );
  const key = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const result = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv },
      key,
      new TextEncoder().encode(JSON.stringify(data)),
    ),
  );
  const bytes = new Uint8Array(16 + result.length);
  bytes.set(iv);
  bytes.set(result, 16);
  return new Request('https://approval.example/api/feishu/callback', {
    method: 'POST',
    body: JSON.stringify({ encrypt: Buffer.from(bytes).toString('base64') }),
  });
}
test('encrypted Feishu callbacks enforce step identity and message binding, and send the next card once', async () => {
  const h = await harness();
  try {
    const t = (await (await h.admin('/templates/ai-access')).json()).data;
    await h.admin('/templates/ai-access', 'PUT', { ...t.draft, mode: 'feishu' });
    await h.admin('/templates/ai-access/publish', 'POST');
    const id = await h.apply();
    let d = await h.detail(id);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].receive_id, 'mock-reviewer-1');
    assert(!JSON.stringify(h.messages[0]).includes('fixture-crypto'));
    assert.equal((await h.decision(id, 1)).status, 403);
    const pending = [];
    const ctx = {
      waitUntil(p) {
        pending.push(p);
      },
    };
    const call = async (step, actor, message, decision = 'approve') => {
      const response = await approval.fetch(
        await callback(h.env, id, step, actor, message, decision),
        h.env,
        ctx,
      );
      await Promise.all(pending.splice(0));
      return response.json();
    };
    assert.equal((await call(1, 'stranger', d.steps[0].message_id)).toast.type, 'error');
    assert.equal((await call(1, 'mock-reviewer-1', 'wrong-message')).toast.type, 'error');
    const firstMessage = d.steps[0].message_id;
    assert.equal((await call(1, 'mock-reviewer-1', firstMessage)).toast.type, 'success');
    d = await h.detail(id);
    assert.equal(d.current_step, 2);
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages[1].receive_id, 'mock-reviewer-2');
    assert.equal((await call(1, 'mock-reviewer-1', firstMessage, 'reject')).toast.type, 'info');
    assert.equal(h.messages.length, 2);
    const result = await call(2, 'mock-reviewer-2', d.steps[1].message_id);
    assert.equal(result.toast.type, 'success');
    assert(!JSON.stringify(result.card).includes('"tag":"button"'));
    assert.equal((await h.detail(id)).status, 'approved');
  } finally {
    h.restore();
  }
});
test('failed Feishu delivery retains pending approval and retries the same message identity', async () => {
  const h = await harness();
  try {
    const t = (await (await h.admin('/templates/ai-access')).json()).data;
    await h.admin('/templates/ai-access', 'PUT', { ...t.draft, mode: 'feishu' });
    await h.admin('/templates/ai-access/publish', 'POST');
    h.failFeishu(true);
    const id = await h.apply();
    let d = await h.detail(id);
    assert.equal(d.status, 'pending');
    assert.equal(d.steps[0].delivery_status, 'failed');
    const uuid = h.messages[0].uuid;
    h.failFeishu(false);
    await h.admin('/requests/' + id + '/retry', 'POST');
    d = await h.detail(id);
    assert.equal(d.steps[0].delivery_status, 'sent');
    assert.equal(h.messages[1].uuid, uuid);
  } finally {
    h.restore();
  }
});

test('the Nowpay final decision requires a product ID and delivers it with the signed result', async () => {
  const h = await harness();
  try {
    h.env.NOWPAY_APPROVAL_TEMPLATE_SLUG = 'ai-access';
    const template = (await (await h.admin('/templates/ai-access')).json()).data;
    await h.admin('/templates/ai-access', 'PUT', {
      ...template.draft,
      mode: 'feishu',
      approvers: [template.draft.approvers[0]],
    });
    await h.admin('/templates/ai-access/publish', 'POST');
    const id = await h.apply();
    const detail = await h.detail(id);
    const card = JSON.parse(h.messages[0].content);
    const form = card.body.elements.find((element) => element.tag === 'form');
    assert(form.elements.some((element) => element.name === 'nowpayProductId'));
    const call = async (decision, fields) => {
      const request = await callback(
        h.env,
        id,
        1,
        detail.steps[0].approver_id,
        detail.steps[0].message_id,
        decision,
        fields,
      );
      const tasks = [];
      const response = await approval.fetch(request, h.env, {
        waitUntil: (task) => tasks.push(task),
      });
      await Promise.all(tasks);
      return response.json();
    };
    assert.equal((await call('approve', {})).toast.type, 'error');
    assert.equal((await h.detail(id)).status, 'pending');
    assert.equal((await call('approve', { nowpayProductId: 'np_d_123' })).toast.type, 'success');
    assert.equal((await h.detail(id)).status, 'approved');
    assert.deepEqual(h.callbackPayloads[0].decision_fields, { nowpayProductId: 'np_d_123' });
    assert.equal((await call('approve', { nowpayProductId: 'np_d_456' })).toast.type, 'info');
    assert.equal(h.callbackCount(), 1);
  } finally {
    h.restore();
  }
});
