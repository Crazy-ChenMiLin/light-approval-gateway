import { isAdmin } from '../legacy/core.js';
import { loadApproval } from '../legacy/approvals.js';
import { decryptFeishu } from '../integrations/feishu.js';
import originalWorker from '../legacy/worker.js';
import { DASHBOARD_HTML } from '../generated/pages.js';
const DASHBOARD_STATUSES = ['pending', 'approved', 'rejected', 'delivery_failed'];
const auditSchemas = new WeakMap();

async function ensureAuditSchema(env) {
  if (!auditSchemas.has(env.DB)) {
    const task = env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS approval_events (
      id TEXT PRIMARY KEY, approval_id TEXT, event_type TEXT NOT NULL,
      actor TEXT, status TEXT, message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`,
    )
      .run()
      .then(() =>
        env.DB.prepare(
          'CREATE INDEX IF NOT EXISTS approval_events_request_time ON approval_events(approval_id, created_at)',
        ).run(),
      )
      .catch((error) => {
        auditSchemas.delete(env.DB);
        throw error;
      });
    auditSchemas.set(env.DB, task);
  }
  await auditSchemas.get(env.DB);
}

function dashboardJSON(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function dashboardPaging(url) {
  const raw = url.searchParams.get('page') || '1';
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 10000) return null;
  return { page: Number(raw), limit: 20, offset: (Number(raw) - 1) * 20 };
}

function dashboardFilter(url, alias = 'a') {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const status = url.searchParams.get('status') || '';
  if (status && !DASHBOARD_STATUSES.includes(status)) return null;
  const clauses = [],
    args = [];
  if (status) {
    clauses.push(`${alias}.status = ?`);
    args.push(status);
  }
  if (q) {
    const value = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    clauses.push(
      `(${alias}.title LIKE ? ESCAPE '\\' OR ${alias}.applicant LIKE ? ESCAPE '\\' OR ${alias}.id LIKE ? ESCAPE '\\')`,
    );
    args.push(value, value, value);
  }
  return { where: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '', args };
}

async function dashboardAPI(request, env, url) {
  if (!isAdmin(request, env)) return dashboardJSON({ error: 'Unauthorized' }, 401);
  if (request.method !== 'GET') return dashboardJSON({ error: 'Method not allowed' }, 405);
  if (url.pathname === '/api/dashboard/session') return dashboardJSON({ success: true });
  const paging = dashboardPaging(url),
    filter = dashboardFilter(url);
  if (!paging || !filter) return dashboardJSON({ error: 'Invalid page or status' }, 400);
  if (url.pathname === '/api/dashboard/approvals') {
    const [list, count, groups] = await env.DB.batch([
      env.DB.prepare(
        `SELECT a.id,a.title,a.applicant,a.approver_user_id,a.status,a.message_id,a.created_at,a.decided_at
        FROM approval_requests a${filter.where} ORDER BY a.created_at DESC,a.id DESC LIMIT ? OFFSET ?`,
      ).bind(...filter.args, paging.limit, paging.offset),
      env.DB.prepare(`SELECT COUNT(*) AS total FROM approval_requests a${filter.where}`).bind(
        ...filter.args,
      ),
      env.DB.prepare('SELECT status,COUNT(*) AS count FROM approval_requests GROUP BY status'),
    ]);
    const summary = { total: 0, pending: 0, approved: 0, rejected: 0, delivery_failed: 0 };
    for (const row of groups.results || []) {
      summary.total += Number(row.count);
      if (DASHBOARD_STATUSES.includes(row.status)) summary[row.status] = Number(row.count);
    }
    return dashboardJSON({
      success: true,
      data: list.results || [],
      total: Number(count.results?.[0]?.total || 0),
      page: paging.page,
      page_size: paging.limit,
      summary,
    });
  }
  const match = url.pathname.match(/^\/api\/dashboard\/approvals\/([a-f0-9-]{36})$/);
  if (match) {
    const approval = await loadApproval(match[1], env);
    if (!approval) return dashboardJSON({ error: 'Approval not found' }, 404);
    await ensureAuditSchema(env);
    const logs = await env.DB.prepare(
      'SELECT * FROM approval_events WHERE approval_id = ? ORDER BY created_at DESC,rowid DESC LIMIT 100',
    )
      .bind(match[1])
      .all();
    return dashboardJSON({
      success: true,
      data: approval,
      events: logs.results || [],
      events_limit: 100,
    });
  }
  if (url.pathname === '/api/dashboard/events') {
    await ensureAuditSchema(env);
    const [list, count] = await env.DB.batch([
      env.DB.prepare(
        `SELECT e.*,a.title,a.applicant FROM approval_events e LEFT JOIN approval_requests a ON a.id=e.approval_id${filter.where}
        ORDER BY e.created_at DESC,e.rowid DESC LIMIT ? OFFSET ?`,
      ).bind(...filter.args, paging.limit, paging.offset),
      env.DB.prepare(
        `SELECT COUNT(*) AS total FROM approval_events e LEFT JOIN approval_requests a ON a.id=e.approval_id${filter.where}`,
      ).bind(...filter.args),
    ]);
    return dashboardJSON({
      success: true,
      data: list.results || [],
      total: Number(count.results?.[0]?.total || 0),
      page: paging.page,
      page_size: paging.limit,
    });
  }
  return dashboardJSON({ error: 'Not Found' }, 404);
}

async function recordApprovalEvents(env, records) {
  if (!records.length) return;
  await ensureAuditSchema(env);
  await env.DB.batch(
    records.map((event) =>
      env.DB.prepare(
        'INSERT INTO approval_events(id,approval_id,event_type,actor,status,message) VALUES(?,?,?,?,?,?)',
      ).bind(
        crypto.randomUUID(),
        event.id,
        event.type,
        event.actor || null,
        event.status || null,
        event.message,
      ),
    ),
  );
}

async function queueApprovalEvents(env, ctx, records) {
  const task = recordApprovalEvents(env, records).catch(() =>
    console.error('[approval.audit] Unable to persist events'),
  );
  if (ctx?.waitUntil) ctx.waitUntil(task);
  else await task;
}

async function trustedCallbackEvent(request, env) {
  try {
    const raw = await request.clone().json();
    if (
      typeof raw?.encrypt !== 'string' ||
      !env.FEISHU_ENCRYPT_KEY ||
      !env.FEISHU_VERIFICATION_TOKEN
    )
      return null;
    const payload = await decryptFeishu(raw.encrypt, env.FEISHU_ENCRYPT_KEY);
    if (
      payload.header?.token !== env.FEISHU_VERIFICATION_TOKEN ||
      payload.header?.app_id !== env.FEISHU_APP_ID ||
      payload.header?.event_type !== 'card.action.trigger'
    )
      return null;
    const event = payload.event;
    return /^[a-f0-9-]{36}$/.test(event?.action?.value?.approval_id || '') ? event : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (
      (url.pathname === '/' || url.pathname === '/dashboard' || url.pathname === '/dashboard/') &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return new Response(request.method === 'HEAD' ? null : DASHBOARD_HTML, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        },
      });
    }
    if (url.pathname === '/api/dashboard' || url.pathname.startsWith('/api/dashboard/')) {
      try {
        return await dashboardAPI(request, env, url);
      } catch {
        console.error('[approval.dashboard] Database query failed');
        return dashboardJSON({ error: 'Database query failed' }, 500);
      }
    }
    // Only observe existing operations. The original handler owns validation and decisions.
    const isCreate =
      request.method === 'POST' && url.pathname === '/api/approvals' && isAdmin(request, env);
    const isCallback = request.method === 'POST' && url.pathname === '/api/feishu/callback';
    const sync =
      request.method === 'POST' &&
      isAdmin(request, env) &&
      url.pathname.match(/^\/api\/approvals\/([a-f0-9-]{36})\/sync-card$/);
    const callback = isCallback ? await trustedCallbackEvent(request, env) : null;
    const response = await originalWorker.fetch(request, env);
    try {
      if (isCreate || callback || sync) {
        const result = await response.clone().json();
        const records = [];
        if (isCreate && result.approval_id) {
          records.push({
            id: result.approval_id,
            type: 'approval.created',
            actor: '管理员',
            status: 'pending',
            message: '创建审批申请',
          });
          records.push({
            id: result.approval_id,
            type: result.success ? 'card.delivered' : 'card.delivery_failed',
            status: result.status,
            message: result.success ? '审批卡片已发送至飞书' : '审批卡片发送失败',
          });
        }
        if (callback) {
          const applied = result.toast?.type === 'success' && result.card;
          const duplicate = result.toast?.type === 'info' && result.card;
          const approved = callback.action?.value?.decision === 'approve';
          records.push({
            id: callback.action.value.approval_id,
            actor: callback.operator?.user_id,
            type: applied
              ? approved
                ? 'approval.approved'
                : 'approval.rejected'
              : duplicate
                ? 'callback.duplicate'
                : 'callback.failed',
            status: applied ? (approved ? 'approved' : 'rejected') : null,
            message: result.toast?.content || '审批回调处理失败',
          });
        }
        if (sync)
          records.push({
            id: sync[1],
            actor: '管理员',
            type: result.success ? 'card.synced' : 'card.sync_failed',
            status: result.status,
            message: result.success ? '飞书卡片状态已同步' : '飞书卡片同步失败',
          });
        await queueApprovalEvents(env, ctx, records);
      }
    } catch {
      console.error('[approval.audit] Unable to capture event');
    }
    return response;
  },
};
