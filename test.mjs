import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import worker from './worker.js';
import { fixtureEnv, seed, callbackRequest } from './test-support.mjs';
const request = (path, env, options = {}) =>
  new Request('https://approval.test' + path, {
    ...options,
    headers: { Authorization: 'Bearer ' + env.ADMIN_API_KEY, ...options.headers },
  });

test('public shell has no embedded data or key; every dashboard API is protected', async () => {
  const env = fixtureEnv();
  seed(env);
  const response = await worker.fetch(new Request('https://approval.test/'), env);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert(body.includes('审批台'));
  assert(!body.includes(env.ADMIN_API_KEY));
  assert(!body.includes('研发设备采购申请'));
  assert(response.headers.get('Content-Security-Policy').includes("frame-ancestors 'none'"));
  for (const path of [
    '/api/dashboard/session',
    '/api/dashboard/approvals',
    '/api/dashboard/events',
    '/api/dashboard/approvals/00000000-0000-4000-8000-000000000000',
  ]) {
    assert.equal(
      (await worker.fetch(new Request('https://approval.test' + path), env)).status,
      401,
    );
  }
  assert.equal(
    (await worker.fetch(request('/api/dashboard/events', env, { method: 'POST' }), env)).status,
    405,
  );
  const script = await readFile(new URL('./web/history/app.js', import.meta.url), 'utf8');
  new vm.Script(script);
});
test('list queries run against SQLite: pagination, summary, filtering, literal wildcards and SQL injection', async () => {
  const env = fixtureEnv();
  seed(env);
  const query = async (path) => (await worker.fetch(request(path, env), env)).json();
  const first = await query('/api/dashboard/approvals');
  assert.equal(first.total, 26);
  assert.equal(first.data.length, 20);
  assert.equal(first.summary.total, 26);
  assert.equal(first.summary.pending, 6);
  const second = await query('/api/dashboard/approvals?page=2');
  assert.equal(second.data.length, 6);
  assert(!second.data.some((r) => first.data.some((f) => f.id === r.id)));
  const pending = await query('/api/dashboard/approvals?status=pending');
  assert.equal(pending.total, 6);
  assert(pending.data.every((r) => r.status === 'pending'));
  assert(
    (await query('/api/dashboard/approvals?q=' + encodeURIComponent('设备'))).data.every((r) =>
      r.title.includes('设备'),
    ),
  );
  for (const text of ["' OR 1=1 --", '%', '_'])
    assert.equal((await query('/api/dashboard/approvals?q=' + encodeURIComponent(text))).total, 0);
  for (const path of [
    '/api/dashboard/approvals?page=0',
    '/api/dashboard/approvals?page=1.5',
    '/api/dashboard/approvals?status=unknown',
  ])
    assert.equal((await worker.fetch(request(path, env), env)).status, 400);
  assert.equal(
    (
      await worker.fetch(
        request('/api/dashboard/approvals/00000000-0000-4000-8000-999999999999', env),
        env,
      )
    ).status,
    404,
  );
});
test('real encrypted Feishu callbacks preserve decisions, reject wrong operators and record duplicate delivery', async () => {
  const env = fixtureEnv();
  seed(env);
  const id = '00000000-0000-4000-8000-000000000000';
  const bad = await worker.fetch(await callbackRequest(env, id, 'approve', 'stranger'), env);
  assert.equal((await bad.json()).toast.type, 'error');
  assert.equal(
    (await env.DB.prepare('SELECT status FROM approval_requests WHERE id=?').bind(id).first())
      .status,
    'pending',
  );
  const response = await worker.fetch(await callbackRequest(env, id), env);
  const result = await response.json();
  assert.equal(result.toast.type, 'success');
  assert(!JSON.stringify(result.card).includes('"tag":"button"'));
  const duplicate = await worker.fetch(await callbackRequest(env, id, 'reject'), env);
  assert.equal((await duplicate.json()).toast.type, 'info');
  assert.equal(
    (await env.DB.prepare('SELECT status FROM approval_requests WHERE id=?').bind(id).first())
      .status,
    'approved',
  );
  const detail = await (
    await worker.fetch(request('/api/dashboard/approvals/' + id, env), env)
  ).json();
  assert.equal(detail.events.length, 3);
  assert(detail.events.some((e) => e.event_type === 'approval.approved'));
  assert(detail.events.some((e) => e.event_type === 'callback.duplicate'));
  assert(detail.events.some((e) => e.event_type === 'callback.failed'));
  const events = await (
    await worker.fetch(
      request('/api/dashboard/events?q=' + encodeURIComponent('研发设备'), env),
      env,
    )
  ).json();
  assert.equal(events.total, 3);
  assert(!JSON.stringify(events).includes(env.FEISHU_ENCRYPT_KEY));
  assert(!JSON.stringify(events).includes(env.FEISHU_VERIFICATION_TOKEN));
});
test('creation and delivery failure retain existing responses and append events without contacting Feishu', async () => {
  const env = fixtureEnv();
  const realFetch = globalThis.fetch;
  let fail = false;
  globalThis.fetch = async (url) =>
    url.toString().includes('/oauth/v3/token')
      ? Response.json({ access_token: 'test-token' })
      : Response.json(
          fail ? { code: 123, msg: 'failed' } : { code: 0, data: { message_id: 'om_test' } },
        );
  try {
    const create = () =>
      worker.fetch(
        request('/api/approvals', env, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '测试审批', applicant: '测试申请人' }),
        }),
        env,
      );
    const first = await create();
    assert.equal(first.status, 201);
    const data = await first.json();
    let detail = await (
      await worker.fetch(request('/api/dashboard/approvals/' + data.approval_id, env), env)
    ).json();
    assert.equal(detail.events.length, 2);
    assert.equal(detail.data.message_id, 'om_test');
    fail = true;
    const failed = await create();
    assert.equal(failed.status, 502);
    const failure = await failed.json();
    detail = await (
      await worker.fetch(request('/api/dashboard/approvals/' + failure.approval_id, env), env)
    ).json();
    assert.equal(detail.data.status, 'delivery_failed');
    assert(detail.events.some((e) => e.event_type === 'card.delivery_failed'));
  } finally {
    globalThis.fetch = realFetch;
  }
});
test('audit database failures do not break an existing approval operation', async () => {
  const env = fixtureEnv();
  seed(env);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (sql.includes('approval_events')) throw Error('audit unavailable');
    return prepare(sql);
  };
  const response = await worker.fetch(
    await callbackRequest(env, '00000000-0000-4000-8000-000000000000'),
    env,
  );
  assert.equal((await response.json()).toast.type, 'success');
  assert.equal(
    (await worker.fetch(new Request('https://approval.test/api/health'), env)).status,
    200,
  );
});
