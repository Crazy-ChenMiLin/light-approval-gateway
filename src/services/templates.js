import { fail, text, bearer } from '../lib/http.js';
import { randomToken, digest, seal, unseal, secureEqual } from '../lib/crypto.js';

export const DEFAULT_FIELDS = [
  {
    key: 'feature',
    label: '申请的 AI 功能',
    type: 'select',
    required: true,
    options: ['AI 写作助手', 'AI 代码助手'],
  },
  { key: 'reason', label: '申请理由', type: 'textarea', required: true, maxLength: 1000 },
];
const types = ['text', 'textarea', 'number', 'select', 'date'];
export function validateFields(fields) {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 30)
    fail(400, '表单需要 1–30 个字段');
  const keys = new Set();
  return fields.map((f) => {
    if (
      !f ||
      !/^[a-z][a-z0-9_]{0,39}$/.test(f.key) ||
      ['constructor', 'prototype'].includes(f.key) ||
      keys.has(f.key)
    )
      fail(400, '字段标识须以小写字母开头，且不能重复');
    keys.add(f.key);
    if (!types.includes(f.type)) fail(400, '不支持的字段类型');
    const clean = {
      key: f.key,
      label: text(f.label, '字段名称', 60),
      type: f.type,
      required: !!f.required,
      maxLength: Math.min(4000, Math.max(1, Number(f.maxLength) || 1000)),
    };
    if (f.type === 'select') {
      if (!Array.isArray(f.options) || !f.options.length || f.options.length > 50)
        fail(400, '下拉选项需要 1–50 项');
      clean.options = [...new Set(f.options.map((v) => text(v, '选项', 100)))];
    }
    return clean;
  });
}
export function validateValues(fields, input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') fail(400, 'fields 必须是对象');
  const known = new Set(fields.map((f) => f.key));
  if (Object.keys(input).some((k) => !known.has(k))) fail(400, '提交了模板以外的字段');
  const result = {};
  for (const f of fields) {
    const v = input[f.key];
    if (v === undefined || v === null || v === '') {
      if (f.required) fail(400, `${f.label}不能为空`);
      continue;
    }
    if (f.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(400, `${f.label}必须是数字`);
      result[f.key] = v;
      continue;
    }
    if (typeof v !== 'string' || v.length > f.maxLength) fail(400, `${f.label}格式不正确或过长`);
    if (f.required && !v.trim()) fail(400, `${f.label}不能为空`);
    if (f.type === 'select' && !f.options.includes(v)) fail(400, `${f.label}不在可选范围内`);
    if (
      f.type === 'date' &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(v) ||
        !Number.isFinite(Date.parse(v)) ||
        new Date(v).toISOString().slice(0, 10) !== v)
    )
      fail(400, `${f.label}需要有效日期`);
    result[f.key] = v.trim();
  }
  return result;
}
function callbackURL(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    fail(400, '请填写完整的结果通知地址');
  }
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.hash ||
    u.port ||
    !u.hostname.includes('.') ||
    /^[\d.]+$/.test(u.hostname) ||
    u.hostname.includes(':') ||
    /(^|\.)(localhost|local|internal|test|invalid)$/.test(u.hostname)
  )
    fail(400, '结果通知地址需要公开的 HTTPS 域名');
  return u.href;
}
export async function validateDraft(input, env, previous) {
  const approvers = input.approvers;
  if (!Array.isArray(approvers) || approvers.length < 1 || approvers.length > 10)
    fail(400, '需要配置 1–10 位审批人');
  const ids = new Set();
  const cleanApprovers = approvers.map((a) => {
    const id = text(a?.id, '审批人编号', 80);
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || ids.has(id)) fail(400, '审批人编号无效或重复');
    ids.add(id);
    return { id, name: text(a?.name, '审批人姓名', 60) };
  });
  if (!['mock', 'feishu'].includes(input.mode)) fail(400, '请选择模拟审批或飞书审批');
  let cipher = previous?.callback_secret_cipher;
  if (input.callback_secret)
    cipher = await seal(text(input.callback_secret, '通知签名密钥', 200), env.APP_CRYPTO_KEY);
  return {
    name: text(input.name, '模板名称', 100),
    fields: validateFields(input.fields),
    approvers: cleanApprovers,
    mode: input.mode,
    callback_url: callbackURL(input.callback_url),
    callback_secret_cipher: cipher || '',
  };
}
export const getTemplate = (env, slug) =>
  env.DB.prepare('SELECT * FROM workflow_templates WHERE slug=?').bind(slug).first();
export function adminTemplate(row) {
  if (!row) return null;
  const draft = JSON.parse(row.draft);
  delete draft.callback_secret_cipher;
  return {
    slug: row.slug,
    name: row.name,
    draft: { ...draft, callback_has_secret: !!JSON.parse(row.draft).callback_secret_cipher },
    version: row.version,
    published: !!row.published,
    updated_at: row.updated_at,
  };
}
export async function saveTemplate(env, slug, input) {
  if (!/^[a-z][a-z0-9-]{1,49}$/.test(slug)) fail(400, '路径需要 2–50 位小写字母、数字或短横线');
  const old = await getTemplate(env, slug);
  const draft = await validateDraft(input, env, old && JSON.parse(old.draft));
  if (old)
    await env.DB.prepare(
      "UPDATE workflow_templates SET name=?,draft=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE slug=?",
    )
      .bind(draft.name, JSON.stringify(draft), slug)
      .run();
  else {
    const key = 'wf_' + randomToken();
    await env.DB.prepare(
      'INSERT INTO workflow_templates(slug,name,draft,key_hash,key_cipher) VALUES(?,?,?,?,?)',
    )
      .bind(
        slug,
        draft.name,
        JSON.stringify(draft),
        await digest(key),
        await seal(key, env.APP_CRYPTO_KEY),
      )
      .run();
  }
  return adminTemplate(await getTemplate(env, slug));
}
export async function publishTemplate(env, slug) {
  const row = await getTemplate(env, slug);
  if (!row) fail(404, '模板不存在');
  const draft = JSON.parse(row.draft);
  if (!draft.callback_secret_cipher) fail(400, '请先配置结果通知签名密钥');
  await env.DB.prepare(
    "UPDATE workflow_templates SET published=draft,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE slug=?",
  )
    .bind(slug)
    .run();
  return adminTemplate(await getTemplate(env, slug));
}
export async function authenticateTemplate(request, env, slug) {
  const row = await getTemplate(env, slug);
  if (!row || !(await secureEqual(await digest(bearer(request)), row.key_hash)))
    fail(401, '申请接口凭证无效');
  if (!row.published) fail(409, '模板尚未发布');
  return row;
}
export async function integration(env, slug, origin) {
  const row = await getTemplate(env, slug);
  if (!row) fail(404, '模板不存在');
  return {
    url: origin + '/api/submit/' + slug,
    key: await unseal(row.key_cipher, env.APP_CRYPTO_KEY),
    version: row.version,
    example: {
      external_id: 'your-unique-request-id',
      applicant: { id: 'your-account-id', name: '申请人姓名' },
      fields: Object.fromEntries(
        JSON.parse(row.published || row.draft).fields.map((f) => [
          f.key,
          f.type === 'number'
            ? 1
            : f.type === 'select'
              ? f.options[0]
              : f.type === 'date'
                ? '2026-10-25'
                : '示例内容',
        ]),
      ),
    },
  };
}
export async function rotateKey(env, slug) {
  const key = 'wf_' + randomToken();
  const r = await env.DB.prepare(
    'UPDATE workflow_templates SET key_hash=?,key_cipher=? WHERE slug=?',
  )
    .bind(await digest(key), await seal(key, env.APP_CRYPTO_KEY), slug)
    .run();
  if (!r.meta?.changes) fail(404, '模板不存在');
  return key;
}
