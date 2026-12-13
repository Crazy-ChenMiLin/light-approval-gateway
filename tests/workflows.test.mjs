import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import approval from '../worker.js';
import demo from '../dist/demo-worker.js';
import { processOutbox } from '../src/services/outbox.js';
import { sign } from '../src/lib/crypto.js';

test('result callbacks use Worker-supported manual redirect handling and reject redirection', async () => {
  const h = await harness();
  try {
    h.redirectCallbacks(true);
    const id = await h.apply();
    await h.decision(id, 1);
    await h.decision(id, 2);
    const d = await h.detail(id);
    assert.equal(d.status, 'approved');
    assert.equal(d.notification_status, 'failed');
    assert.deepEqual(h.callbackRedirectModes, ['manual']);
    assert(d.events.some((e) => e.event_type === 'result.failed' && e.message.includes('302')));
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 403);
  } finally {
    h.restore();
  }
});

test('two separate website backends complete serial approvals and actually enforce mock permissions', async () => {
  const h = await harness();
  try {
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 403);
    const id = await h.apply();
    let d = await h.detail(id);
    assert.notEqual(d.applicant.id, 'forged');
    assert.equal(d.applicant.name, '林小雨（测试账号）');
    assert.deepEqual(
      d.steps.map((s) => s.status),
      ['pending', 'waiting'],
    );
    assert.equal(d.steps[0].delivery_status, 'sent');
    assert.equal(d.steps[1].delivery_status, 'waiting');
    assert.equal((await h.decision(id, 2)).status, 409);
    assert.equal((await h.decision(id, 1, 'approve', 'stranger')).status, 403);
    assert.equal((await h.decision(id, 1)).status, 200);
    d = await h.detail(id);
    assert.equal(d.status, 'pending');
    assert.equal(d.current_step, 2);
    assert.deepEqual(
      d.steps.map((s) => s.status),
      ['approved', 'pending'],
    );
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 403);
    assert.equal((await h.decision(id, 2)).status, 200);
    d = await h.detail(id);
    assert.equal(d.status, 'approved');
    assert.equal(d.notification_status, 'sent');
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 200);
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 代码助手' })).status, 403);
    assert.equal(h.callbackCount(), 1);
    await h.decision(id, 2, 'reject');
    assert.equal((await h.detail(id)).status, 'approved');
    assert.equal(h.callbackCount(), 1);
  } finally {
    h.restore();
  }
});
test('rejection stops the chain, cancels waiting reviewers and never grants permission', async () => {
  const h = await harness();
  try {
    const id = await h.apply();
    await h.decision(id, 1, 'reject');
    const d = await h.detail(id);
    assert.equal(d.status, 'rejected');
    assert.deepEqual(
      d.steps.map((s) => s.status),
      ['rejected', 'cancelled'],
    );
    assert.equal(d.steps[1].delivery_status, 'waiting');
    assert.equal((await h.decision(id, 2)).status, 409);
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 403);
    const second = await h.apply();
    await h.decision(second, 1);
    await h.decision(second, 2, 'reject');
    assert.equal((await h.detail(second)).status, 'rejected');
    assert.equal((await h.site('/session')).status, 200);
  } finally {
    h.restore();
  }
});
test('submission keys cannot change templates, approval rules, accounts or another template requests', async () => {
  const h = await harness();
  try {
    const data = {
      external_id: 'stable-id',
      applicant: { id: 'u1', name: '用户一' },
      fields: { feature: 'AI 写作助手', reason: '申请' },
    };
    assert.equal((await h.submit({ ...data, approvers: ['attacker'] })).status, 400);
    assert.equal((await h.submit(data, 'wrong-key')).status, 401);
    const first = await h.submit(data);
    const id = (await first.json()).approval_id;
    assert.equal(first.status, 201);
    const replay = await h.submit(data);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).approval_id, id);
    assert.equal(
      (await h.submit({ ...data, applicant: { id: 'u2', name: '另一个账号' } })).status,
      409,
    );
    for (const path of [
      '/api/workflows/templates',
      '/api/workflows/requests/' + id + '/mock-decision',
    ]) {
      const r = await approval.fetch(
        new Request('https://approval.example' + path, {
          headers: { Authorization: 'Bearer ' + h.integration.key },
        }),
        h.env,
      );
      assert.equal(r.status, 401);
    }
    const template = (await (await h.admin('/templates/ai-access')).json()).data;
    await h.admin('/templates/other-template', 'PUT', {
      ...template.draft,
      callback_secret: 'another-secret',
    });
    await h.admin('/templates/other-template/publish', 'POST');
    const other = (await (await h.admin('/templates/other-template/integration')).json()).data;
    const r = await approval.fetch(
      new Request('https://approval.example/api/submit/other-template/requests/' + id, {
        headers: { Authorization: 'Bearer ' + other.key },
      }),
      h.env,
    );
    assert.equal(r.status, 404);
    await h.admin('/templates/ai-access/rotate-key', 'POST');
    assert.equal((await h.submit({ ...data, external_id: 'new-id' })).status, 401);
  } finally {
    h.restore();
  }
});
test('published template snapshots preserve in-flight approvals and validate dynamic field schemas', async () => {
  const h = await harness();
  try {
    const id = await h.apply();
    const template = (await (await h.admin('/templates/ai-access')).json()).data;
    const input = {
      ...template.draft,
      approvers: [{ id: 'new-reviewer', name: '新的审批人' }],
      fields: [
        ...template.draft.fields,
        { key: 'budget', label: '预算', type: 'number', required: true },
      ],
    };
    assert.equal((await h.admin('/templates/ai-access', 'PUT', input)).status, 200);
    assert.equal((await h.admin('/templates/ai-access/publish', 'POST')).status, 200);
    let d = await h.detail(id);
    assert.equal(d.template_version, 1);
    assert.equal(d.steps.length, 2);
    assert.equal(d.steps[0].approver_id, 'mock-reviewer-1');
    const bad = {
      external_id: 'new-version',
      applicant: { id: 'u', name: '用户' },
      fields: { feature: 'AI 写作助手', reason: '需要' },
    };
    assert.equal((await h.submit(bad)).status, 400);
    const valid = await h.submit({ ...bad, fields: { ...bad.fields, budget: 12.5 } });
    assert.equal(valid.status, 201);
    d = await h.detail((await valid.json()).approval_id);
    assert.equal(d.template_version, 2);
    assert.equal(d.steps.length, 1);
    assert.equal(d.fields.budget, 12.5);
    assert.equal(
      (
        await h.submit({
          ...bad,
          external_id: 'bad-number',
          fields: { ...bad.fields, budget: '12' },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await h.submit({
          ...bad,
          external_id: 'bad-option',
          fields: { ...bad.fields, budget: 12, feature: '未授权选项' },
        })
      ).status,
      400,
    );
  } finally {
    h.restore();
  }
});
test('concurrent opposite decisions have one atomic winner and a single next-stage notification', async () => {
  const h = await harness();
  try {
    const id = await h.apply();
    const results = await Promise.all([h.decision(id, 1, 'approve'), h.decision(id, 1, 'reject')]);
    assert(results.every((r) => r.status === 200));
    const d = await h.detail(id);
    const events = d.events.filter((e) =>
      ['step.approved', 'step.rejected'].includes(e.event_type),
    );
    assert.equal(events.length, 1);
    assert.equal(
      d.steps[0].status,
      events[0].event_type === 'step.approved' ? 'approved' : 'rejected',
    );
    assert.equal(
      d.deliveries.filter((x) => x.position === 2).length,
      d.status === 'rejected' ? 0 : 1,
    );
  } finally {
    h.restore();
  }
});
test('callback failure is visible, retried durably, signature checked and account binding enforced', async () => {
  const h = await harness();
  try {
    h.rejectCallbacks(true);
    const id = await h.apply();
    await h.decision(id, 1);
    await h.decision(id, 2);
    let d = await h.detail(id);
    assert.equal(d.status, 'approved');
    assert.equal(d.notification_status, 'failed');
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 403);
    h.rejectCallbacks(false);
    await h.admin('/requests/' + id + '/retry', 'POST');
    d = await h.detail(id);
    assert.equal(d.notification_status, 'sent');
    assert.equal((await h.site('/use', 'POST', { feature: 'AI 写作助手' })).status, 200);
    const payload = {
      event_id: crypto.randomUUID(),
      event: 'approval.completed',
      approval_id: id,
      external_id: d.external_id,
      template_slug: 'ai-access',
      status: 'approved',
      applicant: { id: 'wrong-user' },
      fields: d.fields,
    };
    const raw = JSON.stringify(payload),
      time = String(Math.floor(Date.now() / 1000));
    const req = (signature) =>
      new Request('https://demo.example/api/approval-result', {
        method: 'POST',
        headers: { 'X-Approval-Timestamp': time, 'X-Approval-Signature': signature },
        body: raw,
      });
    assert.equal((await demo.fetch(req('forged'), h.demoEnv)).status, 403);
    assert.equal(
      (await demo.fetch(req(await sign(time + '.' + raw, h.demoEnv.CALLBACK_SECRET)), h.demoEnv))
        .status,
      409,
    );
  } finally {
    h.restore();
  }
});
test('demo sessions isolate users, require same-origin actions and never expose service credentials', async () => {
  const h = await harness();
  try {
    const publicResponse = await demo.fetch(new Request('https://demo.example/'), h.demoEnv);
    const text = await publicResponse.text();
    assert(!text.includes(h.integration.key));
    assert(!text.includes(h.env.ADMIN_API_KEY));
    const unauth = await demo.fetch(new Request('https://demo.example/api/session'), h.demoEnv);
    assert.equal(unauth.status, 401);
    const id = await h.apply();
    const other = await demo.fetch(
      new Request('https://demo.example/api/session', {
        method: 'POST',
        headers: { Origin: 'https://demo.example', Authorization: 'Bearer ' + h.env.ADMIN_API_KEY },
      }),
      h.demoEnv,
    );
    const cookie = other.headers.get('Set-Cookie').split(';')[0];
    assert.equal(
      (
        await demo.fetch(
          new Request('https://demo.example/api/applications/' + id, {
            headers: { Cookie: cookie },
          }),
          h.demoEnv,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await demo.fetch(
          new Request('https://demo.example/api/use', {
            method: 'POST',
            headers: { Origin: 'https://evil.example', Cookie: cookie },
            body: JSON.stringify({ feature: 'AI 写作助手' }),
          }),
          h.demoEnv,
        )
      ).status,
      403,
    );
  } finally {
    h.restore();
  }
});
