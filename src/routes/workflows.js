import { json, body, fail, text, bearer } from '../lib/http.js';
import { isAdmin } from '../legacy/core.js';
import {
  saveTemplate,
  publishTemplate,
  adminTemplate,
  authenticateTemplate,
  getTemplate,
  integration,
  rotateKey,
  DEFAULT_FIELDS,
} from '../services/templates.js';
import { createRequest, requestDetail, getRequest, decide } from '../services/workflows.js';
import { dispatch, retryDelivery } from '../services/outbox.js';
import { randomToken } from '../lib/crypto.js';
import { getFeishuToken } from '../integrations/feishu.js';

export async function workflowAPI(request, env, ctx, url) {
  const submit = url.pathname.match(
    /^\/api\/submit\/([a-z][a-z0-9-]{1,49})(?:\/(schema|requests\/([a-f0-9-]{36})))?$/,
  );
  if (submit) {
    const template = await authenticateTemplate(request, env, submit[1]);
    if (request.method === 'GET' && submit[2] === 'schema') {
      const c = JSON.parse(template.published);
      return json({ name: c.name, version: template.version, fields: c.fields });
    }
    if (request.method === 'GET' && submit[3]) {
      const row = await getRequest(env, submit[3]);
      if (!row || row.template_slug !== template.slug) fail(404, '申请不存在');
      const d = await requestDetail(env, row.id);
      delete d.deliveries;
      return json({ data: d });
    }
    if (request.method !== 'POST' || submit[2]) fail(405, '不支持此操作');
    const created = await createRequest(env, template, await body(request));
    if (!ctx?.waitUntil) await dispatch(env, ctx);
    else dispatch(env, ctx);
    return json(
      {
        success: true,
        approval_id: created.id,
        replayed: created.replayed,
        status: (await getRequest(env, created.id)).status,
      },
      created.replayed ? 200 : 201,
    );
  }
  if (!isAdmin(request, env)) fail(401, '请先登录管理员');
  const path = url.pathname.replace(/^\/api\/workflows/, '');
  if (path === '/templates' && request.method === 'GET') {
    const r = await env.DB.prepare(
      'SELECT * FROM workflow_templates ORDER BY updated_at DESC',
    ).all();
    return json({ data: (r.results || []).map(adminTemplate) });
  }
  const templatePath = path.match(
    /^\/templates\/([a-z][a-z0-9-]{1,49})(?:\/(publish|integration|rotate-key))?$/,
  );
  if (templatePath) {
    const [, slug, action] = templatePath;
    if (!action && request.method === 'PUT')
      return json({ data: await saveTemplate(env, slug, await body(request)) });
    if (!action && request.method === 'GET') {
      const t = adminTemplate(await getTemplate(env, slug));
      if (!t) fail(404, '模板不存在');
      return json({ data: t });
    }
    if (action === 'publish' && request.method === 'POST')
      return json({ data: await publishTemplate(env, slug) });
    if (action === 'integration' && request.method === 'GET')
      return json({ data: await integration(env, slug, url.origin) });
    if (action === 'rotate-key' && request.method === 'POST')
      return json({ key: await rotateKey(env, slug) });
    fail(405, '不支持此操作');
  }
  if (path === '/requests' && request.method === 'GET') {
    const status = url.searchParams.get('status') || '';
    const q = (url.searchParams.get('q') || '').slice(0, 100);
    const page = Number(url.searchParams.get('page') || 1);
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 10000 ||
      !['', 'pending', 'approved', 'rejected'].includes(status)
    )
      fail(400, '筛选条件无效');
    const terms = [],
      args = [];
    if (status) {
      terms.push('status=?');
      args.push(status);
    }
    if (q) {
      terms.push(
        "(applicant_name LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR template_slug LIKE ? ESCAPE '\\')",
      );
      const value = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
      args.push(value, value, value);
    }
    const where = terms.length ? ' WHERE ' + terms.join(' AND ') : '';
    const [rows, count] = await env.DB.batch([
      env.DB.prepare(
        `SELECT id,template_slug,template_version,applicant_name,status,current_step,notification_status,created_at FROM workflow_requests${where} ORDER BY created_at DESC,rowid DESC LIMIT 20 OFFSET ?`,
      ).bind(...args, (page - 1) * 20),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM workflow_requests${where}`).bind(...args),
    ]);
    return json({ data: rows.results || [], total: count.results[0].n, page });
  }
  const reqPath = path.match(/^\/requests\/([a-f0-9-]{36})(?:\/(mock-decision|retry))?$/);
  if (reqPath) {
    const [, id, action] = reqPath;
    if (!action && request.method === 'GET') return json({ data: await requestDetail(env, id) });
    if (action === 'mock-decision' && request.method === 'POST') {
      const input = await body(request);
      const r = await decide(env, id, Number(input.position), input.actor, input.decision, 'mock');
      await dispatch(env);
      return json(r);
    }
    if (action === 'retry' && request.method === 'POST') {
      if (!(await getRequest(env, id))) fail(404, '申请不存在');
      await retryDelivery(env, id);
      return json({ data: await requestDetail(env, id) });
    }
    fail(405, '不支持此操作');
  }
  if (path === '/contacts' && request.method === 'GET') {
    const token = await getFeishuToken(env),
      department = url.searchParams.get('department_id') || '0';
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(department)) fail(400, '部门编号不正确');
    const cursor = url.searchParams.get('page_token') || '';
    const contactURL = new URL(
      'https://open.feishu.cn/open-apis/contact/v3/users/find_by_department',
    );
    contactURL.searchParams.set('department_id', department);
    contactURL.searchParams.set('department_id_type', 'department_id');
    contactURL.searchParams.set('user_id_type', 'user_id');
    contactURL.searchParams.set('page_size', '50');
    if (cursor) contactURL.searchParams.set('page_token', cursor);
    const response = await fetch(contactURL, {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(12000),
    });
    const r = await response.json();
    if (!response.ok || r.code !== 0)
      return json(
        {
          error: `读取部门人员失败（飞书 ${r.code}）。请核对部门编号、通讯录权限与可见范围；也可以填写已知的用户编号`,
          code: r.code,
        },
        403,
      );
    return json({
      data: (r.data?.items || [])
        .filter((u) => u.user_id)
        .map((u) => ({ id: u.user_id, name: u.name })),
      has_more: !!r.data?.has_more,
      page_token: r.data?.page_token || '',
    });
  }
  if (path === '/setup-demo' && request.method === 'POST') {
    const exists = await getTemplate(env, 'ai-access');
    if (exists) return json({ data: adminTemplate(exists), created: false });
    if (!env.DEMO_CALLBACK_SECRET || !env.DEMO_URL) fail(503, '模拟网站尚未配置');
    await saveTemplate(env, 'ai-access', {
      name: 'AI 功能权限申请',
      fields: DEFAULT_FIELDS,
      approvers: [
        { id: 'mock-reviewer-1', name: '张三 · 功能负责人' },
        { id: 'mock-reviewer-2', name: '李四 · 管理员' },
      ],
      mode: 'mock',
      callback_url: env.DEMO_URL + '/api/approval-result',
      callback_secret: env.DEMO_CALLBACK_SECRET,
    });
    return json({ data: await publishTemplate(env, 'ai-access'), created: true }, 201);
  }
  fail(404, '接口不存在');
}
