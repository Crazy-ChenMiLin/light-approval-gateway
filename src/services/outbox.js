import { unseal, sign } from '../lib/crypto.js';
import { deliverCard } from '../integrations/workflow-cards.js';
import { getRequest, logEvent } from './workflows.js';

export async function processOutbox(env, limit = 8) {
  const now = Date.now();
  const due = await env.DB.prepare(
    "SELECT id FROM workflow_outbox WHERE (status IN ('pending','retry') AND next_attempt<=?) OR (status='processing' AND locked_until<?) ORDER BY created_at,rowid LIMIT ?",
  )
    .bind(now, now, limit)
    .all();
  for (const candidate of due.results || []) {
    const claim = crypto.randomUUID();
    const job = await env.DB.prepare(
      "UPDATE workflow_outbox SET status='processing',claim_token=?,locked_until=?,attempts=attempts+1 WHERE id=? AND ((status IN ('pending','retry') AND next_attempt<=?) OR (status='processing' AND locked_until<?)) RETURNING *",
    )
      .bind(claim, now + 90000, candidate.id, now, now)
      .first();
    if (!job) continue;
    const row = await getRequest(env, job.request_id);
    try {
      if (!row) throw Error('申请不存在');
      const config = JSON.parse(row.snapshot);
      if (job.kind === 'card') {
        const step = await env.DB.prepare(
          'SELECT * FROM workflow_steps WHERE request_id=? AND position=?',
        )
          .bind(row.id, job.position)
          .first();
        if (
          !step ||
          row.status !== 'pending' ||
          row.current_step !== job.position ||
          step.status !== 'pending'
        ) {
          await env.DB.prepare(
            "UPDATE workflow_outbox SET status='done',last_error=NULL WHERE id=? AND claim_token=?",
          )
            .bind(job.id, claim)
            .run();
          continue;
        }
        const messageId =
          step.message_id ||
          (config.mode === 'mock' ? `mock_${job.id}` : await deliverCard(env, row, step, job.id));
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE workflow_steps SET delivery_status='sent',message_id=? WHERE request_id=? AND position=?",
          ).bind(messageId, row.id, job.position),
          env.DB.prepare(
            "UPDATE workflow_outbox SET status='done',last_error=NULL WHERE id=? AND claim_token=?",
          ).bind(job.id, claim),
          env.DB.prepare(
            'INSERT INTO workflow_events(id,request_id,event_type,actor,message) VALUES(?,?,?,?,?)',
          ).bind(
            crypto.randomUUID(),
            row.id,
            'card.delivered',
            step.approver_name,
            config.mode === 'mock'
              ? `第 ${job.position} 位模拟审批人收到通知`
              : `第 ${job.position} 位审批人已收到飞书卡片`,
          ),
        ]);
      } else {
        if (!['approved', 'rejected'].includes(row.status)) throw Error('申请尚未结束');
        const decision =
          row.template_slug === env.NOWPAY_APPROVAL_TEMPLATE_SLUG
            ? await env.DB.prepare('SELECT fields FROM workflow_decision_fields WHERE request_id=?')
                .bind(row.id)
                .first()
            : null;
        const payload = JSON.stringify({
          event_id: job.id,
          event: 'approval.completed',
          approval_id: row.id,
          external_id: row.external_id,
          template_slug: row.template_slug,
          template_version: row.template_version,
          status: row.status,
          applicant: { id: row.applicant_id, name: row.applicant_name },
          fields: JSON.parse(row.fields),
          ...(decision ? { decision_fields: JSON.parse(decision.fields) } : {}),
          decided_at: row.decided_at,
        });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const secret = await unseal(config.callback_secret_cipher, env.APP_CRYPTO_KEY);
        const response = await fetch(config.callback_url, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            'X-Approval-Timestamp': timestamp,
            'X-Approval-Signature': await sign(timestamp + '.' + payload, secret),
          },
          body: payload,
          signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) throw Error('结果通知未成功，接收网站返回 ' + response.status);
        await env.DB.batch([
          env.DB.prepare("UPDATE workflow_requests SET notification_status='sent' WHERE id=?").bind(
            row.id,
          ),
          env.DB.prepare(
            "UPDATE workflow_outbox SET status='done',last_error=NULL WHERE id=? AND claim_token=?",
          ).bind(job.id, claim),
          env.DB.prepare(
            'INSERT INTO workflow_events(id,request_id,event_type,message) VALUES(?,?,?,?)',
          ).bind(crypto.randomUUID(), row.id, 'result.delivered', '审批结果已送达申请网站'),
        ]);
      }
    } catch (e) {
      const message = String(e.message).slice(0, 200);
      const state = job.attempts >= 10 ? 'failed' : 'retry';
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE workflow_outbox SET status=?,next_attempt=?,last_error=? WHERE id=? AND claim_token=?',
        ).bind(
          state,
          Date.now() + Math.min(3600000, 30000 * 2 ** (job.attempts - 1)),
          message,
          job.id,
          claim,
        ),
        job.kind === 'card'
          ? env.DB.prepare(
              "UPDATE workflow_steps SET delivery_status='failed' WHERE request_id=? AND position=? AND status='pending'",
            ).bind(job.request_id, job.position)
          : env.DB.prepare(
              "UPDATE workflow_requests SET notification_status='failed' WHERE id=?",
            ).bind(job.request_id),
      ]);
      await logEvent(
        env,
        job.request_id,
        job.kind === 'card' ? 'card.failed' : 'result.failed',
        message,
      );
    }
  }
}
export async function retryDelivery(env, id) {
  await env.DB.prepare(
    "UPDATE workflow_outbox SET status='pending',attempts=0,next_attempt=0 WHERE request_id=? AND status IN ('retry','failed')",
  )
    .bind(id)
    .run();
  await processOutbox(env);
}
export function dispatch(env, ctx) {
  const work = processOutbox(env).catch((e) => console.error('[outbox]', e.message));
  if (ctx?.waitUntil) ctx.waitUntil(work);
  return work;
}
