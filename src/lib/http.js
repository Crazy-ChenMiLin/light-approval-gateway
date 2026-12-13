export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const fail = (status, message) => {
  throw new HttpError(status, message);
};
export const json = (data, status = 200, headers = {}) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
export async function body(request) {
  if (Number(request.headers.get('content-length') || 0) > 32768) fail(413, '提交内容过长');
  const text = await request.text();
  if (text.length > 32768) fail(413, '提交内容过长');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    fail(400, '请提交有效 JSON');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') fail(400, '请提交一个对象');
  return value;
}
export const text = (value, label, max = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    fail(400, `${label}不能为空，且不超过 ${max} 字`);
  return value.trim();
};
export const bearer = (request) =>
  (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
export function html(content) {
  return new Response(content, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    },
  });
}
export function sameOrigin(request) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) fail(403, '请从本站发起操作');
}
export async function safely(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof HttpError)) console.error('[workflow]', e.message);
    return json(
      { error: e instanceof HttpError ? e.message : '处理失败，请稍后重试' },
      e.status || 500,
    );
  }
}
