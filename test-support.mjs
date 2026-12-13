import { DatabaseSync } from 'node:sqlite';
export function fixtureDB() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE approval_requests(id TEXT PRIMARY KEY,title TEXT NOT NULL,applicant TEXT NOT NULL,
 approver_user_id TEXT,status TEXT NOT NULL DEFAULT 'pending',message_id TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,decided_at TEXT);`);
  let queue = Promise.resolve();
  const api = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) {
          args = values;
          return stmt;
        },
        async first() {
          return sqlite.prepare(sql).get(...args) || null;
        },
        async all() {
          return { success: true, results: sqlite.prepare(sql).all(...args) };
        },
        async run() {
          const result = sqlite.prepare(sql).run(...args);
          return { success: true, meta: { changes: Number(result.changes) } };
        },
        async result() {
          const s = sqlite.prepare(sql);
          return s.columns().length ? { success: true, results: s.all(...args) } : stmt.run();
        },
      };
      return stmt;
    },
    async batch(statements) {
      const task = queue.then(async () => {
        sqlite.exec('BEGIN');
        try {
          const out = [];
          for (const s of statements) out.push(await s.result());
          sqlite.exec('COMMIT');
          return out;
        } catch (e) {
          sqlite.exec('ROLLBACK');
          throw e;
        }
      });
      queue = task.catch(() => {});
      return task;
    },
    sqlite,
  };
  return api;
}
export function fixtureEnv() {
  return {
    DB: fixtureDB(),
    ADMIN_API_KEY: 'local-preview-key',
    FEISHU_APP_ID: 'test-app',
    FEISHU_APP_SECRET: 'test-secret',
    FEISHU_TEST_USER_ID: 'test-approver',
    FEISHU_ENCRYPT_KEY: 'test-encryption',
    FEISHU_VERIFICATION_TOKEN: 'test-verification',
  };
}
export function seed(env) {
  const stmt = env.DB.sqlite.prepare(
    'INSERT INTO approval_requests(id,title,applicant,approver_user_id,status,message_id,created_at,decided_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  const titles = [
    '研发设备采购申请',
    '十月差旅报销',
    '知识社区内容发布',
    '项目服务器扩容',
    '培训课程预算',
    '设计素材采购',
  ];
  for (let i = 0; i < 26; i++) {
    const status = ['pending', 'approved', 'approved', 'rejected', 'delivery_failed'][i % 5];
    const time = new Date(Date.UTC(2026, 9, 25, 8, 30) - i * 3600000).toISOString();
    stmt.run(
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      titles[i % titles.length] + (i > 5 ? ' · ' + (i + 1) : ''),
      ['陈明', '王晓', '李悦'][i % 3],
      'test-approver',
      status,
      status === 'delivery_failed' ? null : 'om_demo_' + i,
      time,
      ['approved', 'rejected'].includes(status)
        ? new Date(new Date(time).getTime() + 30 * 60000).toISOString()
        : null,
    );
  }
}
export async function callbackRequest(
  env,
  id,
  decision = 'approve',
  operator = env.FEISHU_TEST_USER_ID,
) {
  const approval = await env.DB.prepare('SELECT message_id FROM approval_requests WHERE id=?')
    .bind(id)
    .first();
  const payload = {
    header: {
      token: env.FEISHU_VERIFICATION_TOKEN,
      app_id: env.FEISHU_APP_ID,
      event_type: 'card.action.trigger',
    },
    event: {
      action: { value: { approval_id: id, decision } },
      operator: { user_id: operator },
      context: { open_message_id: approval?.message_id },
    },
  };
  const rawKey = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(env.FEISHU_ENCRYPT_KEY),
  );
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-CBC', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv },
      key,
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  const bytes = new Uint8Array(16 + encrypted.length);
  bytes.set(iv);
  bytes.set(encrypted, 16);
  return new Request('https://approval.test/api/feishu/callback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ encrypt: Buffer.from(bytes).toString('base64') }),
  });
}
