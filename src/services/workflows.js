import { fail, text } from '../lib/http.js';
import { validateValues } from './templates.js';

export const getRequest = (env, id) =>
  env.DB.prepare('SELECT * FROM workflow_requests WHERE id=?').bind(id).first();
export async function requestDetail(env, id) {
  const row = await getRequest(env, id);
  if (!row) fail(404, '申请不存在');
  const [steps, events, outbox] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM workflow_steps WHERE request_id=? ORDER BY position').bind(id),
    env.DB.prepare(
      'SELECT * FROM workflow_events WHERE request_id=? ORDER BY created_at,rowid LIMIT 300',
    ).bind(id),
    env.DB.prepare(
      'SELECT kind,position,status,attempts,last_error FROM workflow_outbox WHERE request_id=? ORDER BY created_at,rowid',
    ).bind(id),
  ]);
  const snapshot = JSON.parse(row.snapshot);
  return {
    id: row.id,
    template_slug: row.template_slug,
    template_name: snapshot.name,
    template_version: row.template_version,
    applicant: { id: row.applicant_id, name: row.applicant_name },
    external_id: row.external_id,
    fields: JSON.parse(row.fields),
    field_schema: snapshot.fields,
    status: row.status,
    current_step: row.current_step,
    mode: snapshot.mode,
    notification_status: row.notification_status,
    created_at: row.created_at,
    decided_at: row.decided_at,
    steps: steps.results || [],
    events: events.results || [],
    deliveries: outbox.results || [],
  };
}
export async function createRequest(env, template, input) {
  if (Object.keys(input).some((k) => !['external_id', 'applicant', 'fields'].includes(k)))
    fail(400, '接口只接受申请信息，审批配置由管理员管理');
  const externalId = text(input.external_id, '外部申请编号', 100);
  const applicant = {
    id: text(input.applicant?.id, '账号编号', 100),
    name: text(input.applicant?.name, '姓名', 100),
  };
  const existing = await env.DB.prepare(
    'SELECT * FROM workflow_requests WHERE template_slug=? AND external_id=?',
  )
    .bind(template.slug, externalId)
    .first();
  const snapshot = JSON.parse(existing?.snapshot || template.published);
  const fields = validateValues(snapshot.fields, input.fields);
  if (existing) {
    if (
      existing.applicant_id !== applicant.id ||
      existing.applicant_name !== applicant.name ||
      JSON.stringify(JSON.parse(existing.fields)) !== JSON.stringify(fields)
    )
      fail(409, '同一申请编号的内容不一致');
    return { id: existing.id, replayed: true };
  }
  const id = crypto.randomUUID();
  const statements = [
    env.DB.prepare(
      'INSERT INTO workflow_requests(id,template_slug,template_version,snapshot,applicant_id,applicant_name,external_id,fields) VALUES(?,?,?,?,?,?,?,?)',
    ).bind(
      id,
      template.slug,
      template.version,
      JSON.stringify(snapshot),
      applicant.id,
      applicant.name,
      externalId,
      JSON.stringify(fields),
    ),
  ];
  snapshot.approvers.forEach((a, i) =>
    statements.push(
      env.DB.prepare(
        'INSERT INTO workflow_steps(request_id,position,approver_id,approver_name,status) VALUES(?,?,?,?,?)',
      ).bind(id, i + 1, a.id, a.name, i === 0 ? 'pending' : 'waiting'),
    ),
  );
  statements.push(
    env.DB.prepare(
      'INSERT INTO workflow_events(id,request_id,event_type,actor,message) VALUES(?,?,?,?,?)',
    ).bind(
      crypto.randomUUID(),
      id,
      'request.created',
      applicant.name,
      `网站传入申请，使用模板第 ${template.version} 版`,
    ),
  );
  statements.push(
    env.DB.prepare(
      'INSERT INTO workflow_outbox(id,unique_key,request_id,kind,position) VALUES(?,?,?,?,?)',
    ).bind(crypto.randomUUID(), `step:${id}:1`, id, 'card', 1),
  );
  try {
    await env.DB.batch(statements);
  } catch (e) {
    const concurrent = await env.DB.prepare(
      'SELECT * FROM workflow_requests WHERE template_slug=? AND external_id=?',
    )
      .bind(template.slug, externalId)
      .first();
    if (!concurrent) throw e;
    if (
      concurrent.applicant_id !== applicant.id ||
      concurrent.applicant_name !== applicant.name ||
      concurrent.fields !== JSON.stringify(fields)
    )
      fail(409, '同一申请编号的内容不一致');
    return { id: concurrent.id, replayed: true };
  }
  return { id, replayed: false };
}
export async function decide(env, id, position, actor, decision, channel, messageId, formValues) {
  if (!['approve', 'reject'].includes(decision)) fail(400, '无效审批操作');
  const row = await getRequest(env, id);
  if (!row) fail(404, '申请不存在');
  const config = JSON.parse(row.snapshot);
  if (channel !== config.mode) fail(403, '此入口不能处理该申请');
  const step = await env.DB.prepare(
    'SELECT * FROM workflow_steps WHERE request_id=? AND position=?',
  )
    .bind(id, position)
    .first();
  if (!step || step.approver_id !== actor) fail(403, '你不是这一环节的审批人');
  if (channel === 'feishu' && (!messageId || messageId !== step.message_id))
    fail(403, '审批卡片不匹配');
  if (step.status === 'approved' || step.status === 'rejected')
    return { duplicate: true, data: await requestDetail(env, id) };
  if (row.status !== 'pending' || row.current_step !== position || step.status !== 'pending')
    fail(409, '还未轮到此环节，或申请已经结束');
  if (step.delivery_status !== 'sent') fail(409, '审批通知尚未送达，请先重试通知');
  const terminal = decision === 'reject' || position === config.approvers.length;
  let resultFields = {};
  if (terminal && row.template_slug === env.NOWPAY_APPROVAL_TEMPLATE_SLUG) {
    if (decision === 'approve') {
      const productId = text(formValues?.nowpayProductId, '即刻收商品 ID', 128);
      if (!/^[A-Za-z0-9_-]+$/.test(productId)) fail(400, '即刻收商品 ID 格式不正确');
      resultFields = { nowpayProductId: productId };
    } else {
      resultFields = { rejectReason: text(formValues?.rejectReason, '驳回原因', 256) };
    }
  }
  const nextStatus = decision === 'reject' ? 'rejected' : terminal ? 'approved' : 'pending';
  const nextStep = terminal ? position : position + 1,
    action = crypto.randomUUID();
  // One compare-and-swap owns this transaction. Every following write is fenced by its unique action token.
  const guard = 'EXISTS(SELECT 1 FROM workflow_requests WHERE id=? AND last_action=?)';
  const statements = [
    env.DB.prepare(
      "UPDATE workflow_requests SET status=?,current_step=?,revision=revision+1,last_action=?,decided_at=CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END,notification_status=CASE WHEN ? THEN 'pending' ELSE notification_status END WHERE id=? AND status='pending' AND current_step=? AND revision=?",
    ).bind(
      nextStatus,
      nextStep,
      action,
      terminal ? 1 : 0,
      terminal ? 1 : 0,
      id,
      position,
      row.revision,
    ),
    env.DB.prepare(
      `UPDATE workflow_steps SET status=?,decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE request_id=? AND position=? AND ${guard}`,
    ).bind(decision === 'approve' ? 'approved' : 'rejected', id, position, id, action),
  ];
  if (decision === 'reject')
    statements.push(
      env.DB.prepare(
        `UPDATE workflow_steps SET status='cancelled' WHERE request_id=? AND status='waiting' AND ${guard}`,
      ).bind(id, id, action),
    );
  else if (!terminal)
    statements.push(
      env.DB.prepare(
        `UPDATE workflow_steps SET status='pending' WHERE request_id=? AND position=? AND status='waiting' AND ${guard}`,
      ).bind(id, nextStep, id, action),
    );
  if (Object.keys(resultFields).length) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO workflow_decision_fields(request_id, fields) SELECT ?,? WHERE ${guard}`,
      ).bind(id, JSON.stringify(resultFields), id, action),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO workflow_events(id,request_id,event_type,actor,message) SELECT ?,?,?,?,? WHERE ${guard}`,
    ).bind(
      crypto.randomUUID(),
      id,
      decision === 'approve' ? 'step.approved' : 'step.rejected',
      step.approver_name,
      `第 ${position} 位审批人${decision === 'approve' ? '同意' : '驳回'}${terminal ? '，审批结束' : '，进入下一环节'}`,
      id,
      action,
    ),
  );
  statements.push(
    env.DB.prepare(
      `INSERT OR IGNORE INTO workflow_outbox(id,unique_key,request_id,kind,position) SELECT ?,?,?,?,? WHERE ${guard}`,
    ).bind(
      crypto.randomUUID(),
      terminal ? `result:${id}` : `step:${id}:${nextStep}`,
      id,
      terminal ? 'callback' : 'card',
      terminal ? null : nextStep,
      id,
      action,
    ),
  );
  const result = await env.DB.batch(statements);
  return { duplicate: result[0].meta?.changes !== 1, data: await requestDetail(env, id) };
}
export async function logEvent(env, id, type, message, actor = null) {
  await env.DB.prepare(
    'INSERT INTO workflow_events(id,request_id,event_type,actor,message) VALUES(?,?,?,?,?)',
  )
    .bind(crypto.randomUUID(), id, type, actor, message)
    .run();
}
