import dashboard from './routes/dashboard.js';
import { workflowAPI } from './routes/workflows.js';
import { html, json, safely } from './lib/http.js';
import { STUDIO_HTML } from './generated/pages.js';
import { decryptFeishu, sendFeishuMessage } from './integrations/feishu.js';
import { getRequest, decide } from './services/workflows.js';
import { workflowCard } from './integrations/workflow-cards.js';
import { dispatch, processOutbox } from './services/outbox.js';

async function workflowCallback(request, env, ctx) {
  let payload;
  try {
    const raw = await request.clone().json();
    if (typeof raw.encrypt !== 'string') return null;
    payload = await decryptFeishu(raw.encrypt, env.FEISHU_ENCRYPT_KEY);
  } catch {
    return null;
  }
  if (
    payload.header?.event_type !== 'card.action.trigger' ||
    !payload.event?.action?.value?.workflow_id
  )
    return null;
  if (
    payload.header.token !== env.FEISHU_VERIFICATION_TOKEN ||
    payload.header.app_id !== env.FEISHU_APP_ID
  )
    return json({ error: 'Invalid callback identity' }, 403);
  const event = payload.event,
    value = event.action.value;
  const response = await safely(async () => {
    const result = await decide(
      env,
      value.workflow_id,
      Number(value.step),
      event.operator?.user_id,
      value.decision,
      'feishu',
      event.context?.open_message_id,
      event.action.form_value,
    );
    dispatch(env, ctx);
    const row = await getRequest(env, value.workflow_id);
    const step = await env.DB.prepare(
      'SELECT * FROM workflow_steps WHERE request_id=? AND position=?',
    )
      .bind(row.id, Number(value.step))
      .first();
    return json({
      toast: {
        type: result.duplicate ? 'info' : 'success',
        content: result.duplicate ? '此环节已处理' : '审批结果已记录',
      },
      card: { type: 'raw', data: workflowCard(row, step, true) },
    });
  });
  if (response.status >= 400) {
    const r = await response.json();
    return json({ toast: { type: 'error', content: r.error } });
  }
  return response;
}
async function notify(request, env) {
  const key = request.headers.get('x-admin-key') || '';
  const allow = [env.NOTIFY_KEY, env.ADMIN_API_KEY].filter(Boolean);
  if (!allow.length || !allow.includes(key)) return json({ error: 'Unauthorized' }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim() || text.length > 8000) return json({ error: 'Invalid text' }, 400);

  const result = await sendFeishuMessage(env, 'text', { text });
  return json(result, result.success ? 200 : 502);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/notify' && request.method === 'POST')
      return safely(() => notify(request, env));
    if (['/admin', '/admin/'].includes(url.pathname) && request.method === 'GET')
      return html(STUDIO_HTML);
    if (
      url.pathname.startsWith('/api/workflows/') ||
      url.pathname === '/api/workflows' ||
      url.pathname.startsWith('/api/submit/')
    )
      return safely(() => workflowAPI(request, env, ctx, url));
    if (url.pathname === '/api/feishu/callback' && request.method === 'POST') {
      const response = await workflowCallback(request, env, ctx);
      if (response) return response;
    }
    return dashboard.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(processOutbox(env, 30));
  },
};
