(() => {
  'use strict';
  const $ = (id) => document.getElementById(id),
    esc = (v) =>
      String(v ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
      );
  const statuses = {
    pending: '审批中',
    waiting: '等待前一位同意',
    approved: '已同意',
    rejected: '已驳回',
    cancelled: '已取消',
  };
  let account,
    permissions = [],
    applications = [],
    schema,
    selected = '',
    externalId = crypto.randomUUID(),
    timer,
    refreshing = false;
  async function api(path, options = {}) {
    const r = await fetch('/api' + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...options.headers },
    });
    const d = await r.json();
    if (!r.ok) {
      const e = Error(d.error || '请求失败');
      e.status = r.status;
      throw e;
    }
    return d;
  }
  function toast(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => ($('toast').hidden = true), 4000);
  }
  function features() {
    return (
      schema?.fields.find((f) => f.key === 'feature')?.options || ['AI 写作助手', 'AI 代码助手']
    );
  }
  function renderPermissions() {
    $('permission-list').innerHTML = features()
      .map((f) => {
        const granted = permissions.some((p) => p.feature === f);
        return `<article class="ability"><div><h3>${esc(f)}</h3><p>${f.includes('代码') ? '代码解读、实现建议与调试辅助' : '内容起草、修改与表达优化'}</p><span class="ability-status ${granted ? 'on' : ''}">${granted ? '已开通' : '需申请权限'}</span></div><button class="secondary" data-feature="${esc(f)}" ${granted ? '' : 'disabled'}>开始使用</button></article>`;
      })
      .join('');
  }
  function renderRecent() {
    $('recent-list').innerHTML = applications.length
      ? applications
          .map(
            (a) =>
              `<div class="recent-row"><span>${esc(a.feature)}</span><span>${a.status === 'approved' ? '审批通过 · 已开通' : a.status === 'rejected' ? '已驳回' : '审批处理中'}</span>${a.approval_id ? `<button data-request="${a.approval_id}">查看进度</button>` : '<span>正在提交</span>'}<small>${esc(new Date(a.created_at).toLocaleString('zh-CN', { hour12: false }))}</small></div>`,
          )
          .join('')
      : '<p class="muted small">还没有申请记录。</p>';
  }
  async function load() {
    const d = await api('/session');
    account = d.account;
    permissions = d.permissions;
    applications = d.applications;
    $('login').hidden = true;
    $('workspace').hidden = false;
    $('account-label').textContent = account.name;
    $('identity').innerHTML =
      `<span class="avatar">林</span><div>${esc(account.name)}<small>${esc(account.id)}</small></div><span>身份由网站提供 · 申请时自动携带</span>`;
    $('admin-link').href = d.approval_url + '/admin';
    renderPermissions();
    renderRecent();
  }
  function renderForm() {
    $('form-fields').innerHTML = schema.fields
      .map(
        (f) =>
          `<label>${esc(f.label)}${f.required ? '<b>*</b>' : ''}${f.type === 'select' ? `<select name="${esc(f.key)}" ${f.required ? 'required' : ''}><option value="">请选择</option>${f.options.map((o) => `<option>${esc(o)}</option>`).join('')}</select>` : f.type === 'textarea' ? `<textarea name="${esc(f.key)}" maxlength="${f.maxLength || 1000}" ${f.required ? 'required' : ''} placeholder="说明你希望如何使用这项功能"></textarea>` : `<input name="${esc(f.key)}" type="${f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}" ${f.type === 'number' ? 'step="any"' : ''} maxlength="${f.maxLength || 1000}" ${f.required ? 'required' : ''}>`}</label>`,
      )
      .join('');
  }
  async function progress(id) {
    selected = id;
    const d = (await api('/applications/' + id)).data;
    if (selected !== id) return;
    $('progress').hidden = false;
    $('progress').innerHTML =
      `<h3>本次申请进度</h3><div class="progress-summary ${d.status}">${d.status === 'pending' ? `等待第 ${d.current_step} 位审批人处理` : d.status === 'approved' ? (permissions.some((p) => p.approval_id === d.id) ? '全部审批通过，网站已开通权限' : '全部审批通过，等待网站接收开通通知') : '申请已驳回，流程结束'}</div>${d.steps.map((s) => `<div class="progress-step ${s.status}">${s.position}. ${esc(s.approver_name)}<small>${esc(statuses[s.status])}</small></div>`).join('')}<p class="muted small" style="margin-top:18px">申请单号：${esc(d.id)}</p>`;
  }
  async function start() {
    await load();
    schema = await api('/schema');
    renderForm();
    renderPermissions();
    const latest = applications.find((a) => a.approval_id);
    if (latest) await progress(latest.approval_id);
  }
  $('login-form').onsubmit = async (e) => {
    e.preventDefault();
    e.submitter.disabled = true;
    try {
      await api('/session', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + $('admin-key').value },
      });
      $('admin-key').value = '';
      $('login-error').textContent = '';
      await start();
    } catch (error) {
      $('login-error').textContent = error.message;
    } finally {
      e.submitter.disabled = false;
    }
  };
  $('apply-form').onsubmit = async (e) => {
    e.preventDefault();
    $('apply-button').disabled = true;
    $('apply-error').textContent = '';
    try {
      const form = new FormData(e.currentTarget),
        fields = {};
      for (const f of schema.fields) {
        const v = form.get(f.key);
        if (v !== null && v !== '') fields[f.key] = f.type === 'number' ? Number(v) : String(v);
      }
      const r = await api('/apply', {
        method: 'POST',
        body: JSON.stringify({ external_id: externalId, fields }),
      });
      externalId = crypto.randomUUID();
      await load();
      await progress(r.approval_id);
      toast('申请已提交，等待第一位审批人处理');
    } catch (error) {
      $('apply-error').textContent = error.message;
    } finally {
      $('apply-button').disabled = false;
    }
  };
  $('recent-list').onclick = async (e) => {
    const b = e.target.closest('[data-request]');
    if (b)
      try {
        await progress(b.dataset.request);
      } catch (error) {
        toast(error.message);
      }
  };
  $('permission-list').onclick = async (e) => {
    const b = e.target.closest('[data-feature]');
    if (!b) return;
    b.disabled = true;
    try {
      const d = await api('/use', {
        method: 'POST',
        body: JSON.stringify({ feature: b.dataset.feature }),
      });
      $('use-result').hidden = false;
      $('use-result').textContent = d.result;
    } catch (error) {
      toast(error.message);
    } finally {
      b.disabled = false;
    }
  };
  setInterval(async () => {
    if (!account || document.hidden || refreshing) return;
    refreshing = true;
    try {
      await load();
      if (selected) await progress(selected);
    } catch (e) {
      if (e.status === 401) {
        account = null;
        $('workspace').hidden = true;
        $('login').hidden = false;
      } else toast(e.message);
    } finally {
      refreshing = false;
    }
  }, 5000);
  start().catch((e) => {
    if (e.status !== 401) $('login-error').textContent = e.message;
  });
})();
