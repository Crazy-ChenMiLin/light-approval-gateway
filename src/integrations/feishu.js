const FEISHU_API = 'https://open.feishu.cn/open-apis';
export async function decryptFeishu(encrypted, encryptKey) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encryptKey));

  const key = await crypto.subtle.importKey('raw', hash, { name: 'AES-CBC' }, false, ['decrypt']);

  const bytes = Uint8Array.from(atob(encrypted), (c) => c.charCodeAt(0));

  if (bytes.length < 32) {
    throw new Error('Invalid encrypted payload');
  }

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-CBC',
      iv: bytes.slice(0, 16),
    },
    key,
    bytes.slice(16),
  );

  return JSON.parse(new TextDecoder().decode(plaintext));
}

// ==================== 飞书 Token ====================

export async function getFeishuToken(env) {
  const response = await fetch('https://accounts.feishu.cn/oauth/v3/token', {
    method: 'POST',
    signal: AbortSignal.timeout(12000),
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: env.FEISHU_APP_ID,
      client_secret: env.FEISHU_APP_SECRET,
    }),
  });

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error(`Feishu token failed: ${data.code ?? response.status}`);
  }

  return data.access_token;
}

export async function sendFeishuMessage(env, type, content) {
  const token = await getFeishuToken(env);

  const response = await fetch(`${FEISHU_API}/im/v1/messages?receive_id_type=user_id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      receive_id: env.FEISHU_TEST_USER_ID,
      msg_type: type,
      content: JSON.stringify(content),
    }),
  });

  const data = await response.json();

  return {
    success: response.ok && data.code === 0,
    code: data.code ?? null,
    message: data.msg ?? '',
    message_id: data.data?.message_id ?? null,
  };
}
