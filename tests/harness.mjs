import { readFile } from 'node:fs/promises';
import approval from '../worker.js';
import demo from '../dist/demo-worker.js';
import { fixtureEnv } from '../test-support.mjs';
export async function harness() {
  const env = fixtureEnv();
  env.APP_CRYPTO_KEY = 'fixture-crypto';
  env.DEMO_CALLBACK_SECRET = 'fixture-callback';
  env.DEMO_URL = 'https://demo.example';
  env.DB.sqlite.exec(
    await readFile(new URL('../migrations/0001_workflows.sql', import.meta.url), 'utf8'),
  );
  env.DB.sqlite.exec(
    await readFile(
      new URL('../migrations/0002_workflow_decision_fields.sql', import.meta.url),
      'utf8',
    ),
  );
  const demoEnv = {
    DB: env.DB,
    APPROVAL_URL: 'https://approval.example',
    TEMPLATE_SLUG: 'ai-access',
    CALLBACK_SECRET: env.DEMO_CALLBACK_SECRET,
  };
  const originalFetch = globalThis.fetch;
  let redirectCallback = false;
  const callbackRedirectModes = [];
  let rejectCallback = false,
    feishuFailure = false,
    callbackCount = 0;
  const messages = [];
  const callbackPayloads = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init),
      url = new URL(request.url);
    if (url.origin === 'https://approval.example') return approval.fetch(request, env);
    if (url.origin === 'https://demo.example') {
      callbackCount++;
      callbackPayloads.push(await request.clone().json());
      callbackRedirectModes.push(request.redirect);
      if (redirectCallback)
        return new Response('', {
          status: 302,
          headers: { Location: 'https://untrusted.example/receive' },
        });
      if (rejectCallback) return new Response('unavailable', { status: 503 });
      return demo.fetch(request, demoEnv);
    }
    if (url.hostname === 'accounts.feishu.cn')
      return Response.json({ access_token: 'test-access-token' });
    if (url.hostname === 'open.feishu.cn') {
      const sent = await request.json();
      messages.push(sent);
      return Response.json(
        feishuFailure ? { code: 999 } : { code: 0, data: { message_id: 'om_' + sent.uuid } },
      );
    }
    throw Error('Unexpected network request ' + request.url);
  };
  const admin = async (path, method = 'GET', input) =>
    approval.fetch(
      new Request('https://approval.example/api/workflows' + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + env.ADMIN_API_KEY,
          'Content-Type': 'application/json',
        },
        ...(input ? { body: JSON.stringify(input) } : {}),
      }),
      env,
    );
  await admin('/setup-demo', 'POST');
  const integration = (await (await admin('/templates/ai-access/integration')).json()).data;
  demoEnv.SUBMIT_KEY = integration.key;
  let cookie = '';
  const site = async (path, method = 'GET', input, headers = {}) =>
    demo.fetch(
      new Request('https://demo.example/api' + path, {
        method,
        headers: {
          Origin: 'https://demo.example',
          Cookie: cookie,
          'Content-Type': 'application/json',
          ...headers,
        },
        ...(input ? { body: JSON.stringify(input) } : {}),
      }),
      demoEnv,
    );
  const login = await site('/session', 'POST', null, {
    Authorization: 'Bearer ' + env.ADMIN_API_KEY,
  });
  cookie = login.headers.get('Set-Cookie').split(';')[0];
  const submit = async (input, key = integration.key, slug = 'ai-access') =>
    approval.fetch(
      new Request('https://approval.example/api/submit/' + slug, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }),
      env,
    );
  const apply = async (feature = 'AI 写作助手') => {
    const r = await site('/apply', 'POST', {
      external_id: crypto.randomUUID(),
      applicant: { id: 'forged', name: 'forged' },
      fields: { feature, reason: '测试 AI 功能申请' },
    });
    if (r.status !== 201) throw Error(JSON.stringify(await r.json()));
    return (await r.json()).approval_id;
  };
  const detail = async (id) => (await (await admin('/requests/' + id)).json()).data;
  const decision = (id, position, decision = 'approve', actor = 'mock-reviewer-' + position) =>
    admin('/requests/' + id + '/mock-decision', 'POST', { position, actor, decision });
  return {
    env,
    demoEnv,
    admin,
    site,
    submit,
    apply,
    detail,
    decision,
    integration,
    messages,
    callbackPayloads,
    callbackRedirectModes,
    redirectCallbacks(value) {
      redirectCallback = value;
    },
    rejectCallbacks(value) {
      rejectCallback = value;
    },
    failFeishu(value) {
      feishuFailure = value;
    },
    callbackCount: () => callbackCount,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}
