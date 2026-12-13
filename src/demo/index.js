import { json, html, body, fail, safely, sameOrigin, bearer, text } from '../lib/http.js';
import { randomToken, digest, sign, secureEqual } from '../lib/crypto.js';
import { DEMO_HTML } from '../generated/pages.js';

async function approvalFetch(env, path, options = {}) {
  const response = await fetch(env.APPROVAL_URL + path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + env.SUBMIT_KEY,
      ...options.headers,
    },
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) fail(response.status, data.error || '审批网站暂时不可用');
  return data;
}
async function session(request, env) {
  const token = (request.headers.get('Cookie') || '')
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith('demo_session='))
    ?.slice(13);
  if (!token) fail(401, '请先开启测试会话');
  const s = await env.DB.prepare('SELECT * FROM demo_sessions WHERE token_hash=? AND expires_at>?')
    .bind(await digest(token), Date.now())
    .first();
  if (!s) fail(401, '测试会话已过期，请重新开启');
  return s;
}
async function callback(request, env) {
  const raw = await request.text();
  if (raw.length > 32768) fail(413, '内容过长');
  const time = request.headers.get('X-Approval-Timestamp') || '';
  if (
    !env.CALLBACK_SECRET ||
    !/^\d+$/.test(time) ||
    Math.abs(Date.now() / 1000 - Number(time)) > 300 ||
    !(await secureEqual(
      request.headers.get('X-Approval-Signature') || '',
      await sign(time + '.' + raw, env.CALLBACK_SECRET),
    ))
  )
    fail(403, '结果通知签名无效');
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    fail(400, '无效通知');
  }
  if (
    value.event !== 'approval.completed' ||
    value.template_slug !== env.TEMPLATE_SLUG ||
    !['approved', 'rejected'].includes(value.status) ||
    typeof value.event_id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.approval_id)
  )
    fail(400, '无效审批结果');
  const application = await env.DB.prepare('SELECT * FROM demo_applications WHERE external_id=?')
    .bind(value.external_id)
    .first();
  if (
    !application ||
    application.account_id !== value.applicant?.id ||
    application.feature !== value.fields?.feature ||
    (application.approval_id && application.approval_id !== value.approval_id)
  )
    fail(409, '审批结果与原申请不一致');
  const seen = await env.DB.prepare('SELECT event_id FROM demo_callback_receipts WHERE event_id=?')
    .bind(value.event_id)
    .first();
  if (seen) return json({ received: true, duplicate: true });
  const stmts = [
    env.DB.prepare('INSERT OR IGNORE INTO demo_callback_receipts(event_id) VALUES(?)').bind(
      value.event_id,
    ),
    env.DB.prepare('UPDATE demo_applications SET status=?,approval_id=? WHERE external_id=?').bind(
      value.status,
      value.approval_id,
      value.external_id,
    ),
  ];
  if (value.status === 'approved')
    stmts.push(
      env.DB.prepare(
        "INSERT INTO demo_permissions(account_id,feature,approval_id) VALUES(?,?,?) ON CONFLICT(account_id,feature) DO UPDATE SET approval_id=excluded.approval_id,granted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      ).bind(application.account_id, application.feature, value.approval_id),
    );
  await env.DB.batch(stmts);
  return json({ received: true, granted: value.status === 'approved' });
}
export default {
  async fetch(request, env) {
    return safely(async () => {
      const url = new URL(request.url);
      if (url.pathname === '/' && request.method === 'GET') return html(DEMO_HTML);
      if (url.pathname === '/api/health' && request.method === 'GET') return json({ demo: 'ok' });
      if (url.pathname === '/api/approval-result' && request.method === 'POST')
        return callback(request, env);
      if (request.method === 'POST') sameOrigin(request);
      if (url.pathname === '/api/session' && request.method === 'POST') {
        const key = bearer(request);
        if (!key) fail(401, '请输入管理员密钥开启测试');
        const check = await fetch(env.APPROVAL_URL + '/api/dashboard/session', {
          headers: { Authorization: 'Bearer ' + key },
          signal: AbortSignal.timeout(12000),
        });
        if (!check.ok) fail(401, '管理员密钥无效');
        const token = randomToken(),
          id = 'demo_' + crypto.randomUUID();
        await env.DB.prepare('DELETE FROM demo_sessions WHERE expires_at<?').bind(Date.now()).run();
        await env.DB.prepare(
          'INSERT INTO demo_sessions(token_hash,account_id,name,expires_at) VALUES(?,?,?,?)',
        )
          .bind(await digest(token), id, '林小雨（测试账号）', Date.now() + 86400000)
          .run();
        return json({ success: true }, 200, {
          'Set-Cookie': `demo_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400`,
        });
      }
      const s = await session(request, env);
      if (url.pathname === '/api/session' && request.method === 'GET') {
        const [permissions, applications] = await env.DB.batch([
          env.DB.prepare(
            'SELECT feature,approval_id,granted_at FROM demo_permissions WHERE account_id=?',
          ).bind(s.account_id),
          env.DB.prepare(
            'SELECT * FROM demo_applications WHERE account_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20',
          ).bind(s.account_id),
        ]);
        return json({
          account: { id: s.account_id, name: s.name },
          permissions: permissions.results,
          applications: applications.results,
          approval_url: env.APPROVAL_URL,
          template_slug: env.TEMPLATE_SLUG,
        });
      }
      if (url.pathname === '/api/schema' && request.method === 'GET')
        return json(await approvalFetch(env, `/api/submit/${env.TEMPLATE_SLUG}/schema`));
      if (url.pathname === '/api/apply' && request.method === 'POST') {
        const input = await body(request);
        const externalId = text(input.external_id, '测试申请编号', 100);
        const feature = text(input.fields?.feature, 'AI 功能', 100);
        const old = await env.DB.prepare('SELECT * FROM demo_applications WHERE external_id=?')
          .bind(externalId)
          .first();
        if (old && old.account_id !== s.account_id) fail(409, '申请编号已被使用');
        await env.DB.prepare(
          "INSERT OR IGNORE INTO demo_applications(external_id,account_id,feature,status) VALUES(?,?,?,'pending')",
        )
          .bind(externalId, s.account_id, feature)
          .run();
        const result = await approvalFetch(env, `/api/submit/${env.TEMPLATE_SLUG}`, {
          method: 'POST',
          body: JSON.stringify({
            external_id: externalId,
            applicant: { id: s.account_id, name: s.name },
            fields: input.fields,
          }),
        });
        await env.DB.prepare(
          'UPDATE demo_applications SET approval_id=? WHERE external_id=? AND account_id=?',
        )
          .bind(result.approval_id, externalId, s.account_id)
          .run();
        return json(result, 201);
      }
      const status = url.pathname.match(/^\/api\/applications\/([a-f0-9-]{36})$/);
      if (status && request.method === 'GET') {
        const a = await env.DB.prepare(
          'SELECT * FROM demo_applications WHERE approval_id=? AND account_id=?',
        )
          .bind(status[1], s.account_id)
          .first();
        if (!a) fail(404, '申请不存在');
        return json(
          await approvalFetch(env, `/api/submit/${env.TEMPLATE_SLUG}/requests/${status[1]}`),
        );
      }
      if (url.pathname === '/api/use' && request.method === 'POST') {
        const input = await body(request);
        const feature = text(input.feature, '功能', 100);
        const permission = await env.DB.prepare(
          'SELECT * FROM demo_permissions WHERE account_id=? AND feature=?',
        )
          .bind(s.account_id, feature)
          .first();
        if (!permission) fail(403, '该账号尚未开通此功能');
        return json({
          success: true,
          result: `${feature}已可使用。这里是模拟返回，未调用付费 AI 接口。`,
          approval_id: permission.approval_id,
        });
      }
      fail(404, '接口不存在');
    });
  },
};
