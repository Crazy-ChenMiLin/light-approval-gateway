(() => {
  'use strict';
  const $ = (id) => document.getElementById(id),
    esc = (v) =>
      String(v ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
      );
  const fieldTypes = {
    text: ['单行文本', 'T'],
    textarea: ['多行文本', '☷'],
    number: ['数字', '＃'],
    select: ['下拉选择', '⌄'],
    date: ['日期', '▦'],
  };
  const labels = {
    pending: '审批中',
    waiting: '未开始',
    approved: '已通过',
    rejected: '已驳回',
    cancelled: '已取消',
    sent: '已送达',
    failed: '失败',
    retry: '等待重试',
    processing: '处理中',
    done: '完成',
  };
  const defaultFields = [
    {
      key: 'feature',
      label: '申请的 AI 功能',
      type: 'select',
      required: true,
      options: ['AI 写作助手', 'AI 代码助手'],
    },
    { key: 'reason', label: '申请理由', type: 'textarea', required: true, maxLength: 1000 },
  ];
  let key = '',
    templates = [],
    draft = null,
    slug = '',
    selected = 0,
    page = 1,
    total = 0,
    requestId = '',
    activeTab = 'templates',
    contactCursor = '',
    contacts = [],
    dirty = false,
    toastTimer,
    detailGeneration = 0;
  const badge = (s) => `<span class="badge ${esc(s)}">${esc(labels[s] || s)}</span>`;
  const date = (v) =>
    v
      ? new Date(v.includes('T') ? v : v.replace(' ', 'T') + 'Z').toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour12: false,
        })
      : '—';
  function toast(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($('toast').hidden = true), 4000);
  }
  async function api(path, options = {}) {
    const r = await fetch('/api/workflows' + path, {
      ...options,
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });
    const d = await r.json();
    if (r.status === 401) {
      logout();
      throw Error('登录已失效，请重新输入管理员密钥');
    }
    if (!r.ok) throw Error(d.error || '操作失败');
    return d;
  }
  function changed() {
    dirty = true;
    $('dirty').textContent = '有未保存修改';
  }
  function clean() {
    dirty = false;
    $('dirty').textContent = '草稿已保存';
  }
  function logout() {
    key = '';
    templates = [];
    draft = null;
    slug = '';
    requestId = '';
    detailGeneration++;
    $('app').hidden = true;
    $('login').hidden = false;
    $('logout').hidden = true;
    $('admin-key').value = '';
    $('integration').hidden = true;
    $('integration-key').value = '';
    $('callback-secret').value = '';
    $('request-list').replaceChildren();
    $('request-detail').replaceChildren();
  }
  function run(fn) {
    return async (event) => {
      const button = event?.currentTarget;
      if (button?.tagName === 'BUTTON') button.disabled = true;
      try {
        await fn(event);
      } catch (e) {
        toast(e.message);
      } finally {
        if (button?.isConnected) button.disabled = false;
      }
    };
  }
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.submitter;
    button.disabled = true;
    try {
      key = $('admin-key').value;
      await api('/templates');
      $('admin-key').value = '';
      $('login-error').textContent = '';
      $('login').hidden = true;
      $('app').hidden = false;
      $('logout').hidden = false;
      await loadTemplates();
    } catch (e) {
      key = '';
      $('login-error').textContent = e.message;
    } finally {
      button.disabled = false;
    }
  });
  $('logout').onclick = logout;
  async function loadTemplates(chosen) {
    templates = (await api('/templates')).data;
    $('template-select').innerHTML =
      '<option value="">新模板</option>' +
      templates
        .map((t) => `<option value="${esc(t.slug)}">${esc(t.name)} · ${esc(t.slug)}</option>`)
        .join('');
    const target = chosen || templates[0]?.slug;
    if (target) loadTemplate(templates.find((t) => t.slug === target));
    else newTemplate();
  }
  function loadTemplate(t) {
    if (!t) return newTemplate();
    slug = t.slug;
    draft = structuredClone(t.draft);
    selected = 0;
    $('template-select').value = slug;
    $('template-slug').value = slug;
    $('template-slug').disabled = true;
    $('template-version').textContent = t.published ? `已发布 · 第 ${t.version} 版` : '未发布';
    $('show-integration').hidden = !t.published;
    populate();
    clean();
  }
  function newTemplate() {
    slug = '';
    draft = {
      name: 'AI 功能权限申请',
      mode: 'mock',
      fields: structuredClone(defaultFields),
      approvers: [
        { id: 'mock-reviewer-1', name: '张三 · 功能负责人' },
        { id: 'mock-reviewer-2', name: '李四 · 管理员' },
      ],
      callback_url: 'https://ai-access-demo.2648740368-855.workers.dev/api/approval-result',
    };
    selected = 0;
    $('template-select').value = '';
    $('template-slug').disabled = false;
    $('template-slug').value = templates.some((t) => t.slug === 'ai-access')
      ? 'new-application'
      : 'ai-access';
    $('template-version').textContent = '未发布';
    $('show-integration').hidden = true;
    populate();
    dirty = false;
    $('dirty').textContent = '新模板';
  }
  function populate() {
    $('template-name').value = draft.name;
    $('template-mode').value = draft.mode;
    $('callback-url').value = draft.callback_url;
    $('callback-secret').value = '';
    $('callback-secret').placeholder = draft.callback_has_secret
      ? '已配置，留空保留'
      : '首次配置时填写';
    $('integration').hidden = true;
    $('save-status').textContent = '';
    renderFields();
    renderProperties();
    renderApprovers();
    modeNote();
  }
  function collect() {
    draft.name = $('template-name').value;
    draft.mode = $('template-mode').value;
    draft.callback_url = $('callback-url').value;
    return { ...draft, callback_secret: $('callback-secret').value };
  }
  function modeNote() {
    $('mode-note').textContent =
      $('template-mode').value === 'mock'
        ? '模拟操作仅对管理员开放，不会发送飞书消息。'
        : '申请会依次发送到下列用户的飞书，请使用真实用户编号。';
  }
  for (const id of ['template-name', 'template-slug', 'callback-url', 'callback-secret'])
    $(id).addEventListener('input', changed);
  $('template-mode').addEventListener('change', () => {
    modeNote();
    changed();
  });
  $('template-select').onchange = () => {
    if (dirty && !confirm('放弃当前未保存的修改？')) {
      $('template-select').value = slug;
      return;
    }
    loadTemplate(templates.find((t) => t.slug === $('template-select').value));
  };
  $('new-template').onclick = () => {
    if (!dirty || confirm('放弃当前未保存的修改？')) newTemplate();
  };
  $('components').innerHTML = Object.entries(fieldTypes)
    .map(
      ([type, [label, icon]]) =>
        `<button class="component" draggable="true" data-type="${type}"><span>${icon}</span>${label}</button>`,
    )
    .join('');
  function addField(type, index = draft.fields.length) {
    if (draft.fields.length >= 30) return toast('最多添加 30 个字段');
    let n = 1;
    while (draft.fields.some((f) => f.key === 'field_' + n)) n++;
    draft.fields.splice(index, 0, {
      key: 'field_' + n,
      label: fieldTypes[type][0],
      type,
      required: false,
      maxLength: 1000,
      ...(type === 'select' ? { options: ['选项一', '选项二'] } : {}),
    });
    selected = index;
    changed();
    renderFields();
    renderProperties();
  }
  $('components').onclick = (e) => {
    const button = e.target.closest('[data-type]');
    if (button) addField(button.dataset.type);
  };
  $('components').ondragstart = (e) => {
    const button = e.target.closest('[data-type]');
    if (button) e.dataTransfer.setData('text/plain', JSON.stringify({ type: button.dataset.type }));
  };
  function fieldInput(f) {
    if (f.type === 'textarea')
      return '<textarea tabindex="-1" placeholder="请输入' + esc(f.label) + '"></textarea>';
    if (f.type === 'select')
      return (
        '<select tabindex="-1"><option>请选择' +
        esc(f.label) +
        '</option>' +
        f.options.map((v) => '<option>' + esc(v) + '</option>').join('') +
        '</select>'
      );
    return `<input tabindex="-1" type="${f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}" placeholder="请输入${esc(f.label)}">`;
  }
  function renderFields() {
    $('field-canvas').innerHTML = draft.fields
      .map(
        (f, i) =>
          `<article class="field ${selected === i ? 'selected' : ''}" draggable="true" data-index="${i}" tabindex="0" role="button" aria-label="编辑字段 ${esc(f.label)}"><div class="field-meta"><span class="field-key">⠿ ${esc(f.key)}</span><div class="field-actions"><button data-move="-1" aria-label="上移 ${esc(f.label)}">↑</button><button data-move="1" aria-label="下移 ${esc(f.label)}">↓</button><button data-delete="true" aria-label="删除 ${esc(f.label)}">删除</button></div></div><label>${esc(f.label)}${f.required ? '<b>*</b>' : ''}</label>${fieldInput(f)}</article>`,
      )
      .join('');
  }
  function renderProperties() {
    const f = draft.fields[selected];
    if (!f) {
      $('field-properties').innerHTML = '<p class="muted">添加或选择一个字段。</p>';
      return;
    }
    $('field-properties').innerHTML =
      `<label>字段名称<input data-prop="label" maxlength="60" value="${esc(f.label)}"></label><label>字段标识<input data-prop="key" maxlength="40" value="${esc(f.key)}"></label><p class="hint">网站提交时使用的名称，例如 feature。发布后修改可能影响调用方。</p><label>字段类型<select data-prop="type">${Object.entries(
        fieldTypes,
      )
        .map(([k, [v]]) => `<option value="${k}" ${f.type === k ? 'selected' : ''}>${v}</option>`)
        .join(
          '',
        )}</select></label><label class="check-label"><input type="checkbox" data-prop="required" ${f.required ? 'checked' : ''}>必须填写</label>${f.type === 'select' ? `<label>下拉选项<textarea data-prop="options" placeholder="每行一个选项">${esc(f.options.join('\n'))}</textarea></label>` : ['text', 'textarea'].includes(f.type) ? `<label>最多字数<input type="number" data-prop="maxLength" min="1" max="4000" value="${f.maxLength || 1000}"></label>` : ''}`;
  }
  function updateProperty(e) {
    const prop = e.target.dataset.prop,
      f = draft.fields[selected];
    if (!prop || !f) return;
    f[prop] =
      prop === 'required'
        ? e.target.checked
        : prop === 'maxLength'
          ? Number(e.target.value)
          : prop === 'options'
            ? e.target.value
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean)
            : e.target.value;
    if (prop === 'type' && f.type === 'select' && !f.options) f.options = ['选项一', '选项二'];
    changed();
    renderFields();
    if (prop === 'type') renderProperties();
  }
  $('field-properties').addEventListener('change', updateProperty);
  $('field-properties').addEventListener('input', updateProperty);
  function moveField(index, to) {
    if (to < 0 || to >= draft.fields.length) return;
    const [f] = draft.fields.splice(index, 1);
    draft.fields.splice(to, 0, f);
    selected = to;
    changed();
    renderFields();
    renderProperties();
  }
  $('field-canvas').onclick = (e) => {
    const node = e.target.closest('[data-index]');
    if (!node) return;
    const index = Number(node.dataset.index);
    if (e.target.closest('[data-delete]')) {
      draft.fields.splice(index, 1);
      selected = Math.min(index, draft.fields.length - 1);
      changed();
    } else if (e.target.closest('[data-move]'))
      return moveField(index, index + Number(e.target.closest('[data-move]').dataset.move));
    else selected = index;
    renderFields();
    renderProperties();
  };
  $('field-canvas').onkeydown = (e) => {
    if (e.target.matches('.field') && ['Enter', ' '].includes(e.key)) {
      e.preventDefault();
      selected = Number(e.target.dataset.index);
      renderFields();
      renderProperties();
    }
  };
  $('field-canvas').ondragstart = (e) => {
    const node = e.target.closest('[data-index]');
    if (node)
      e.dataTransfer.setData('text/plain', JSON.stringify({ index: Number(node.dataset.index) }));
  };
  $('field-canvas').ondragover = (e) => {
    e.preventDefault();
    $('field-canvas').classList.add('over');
  };
  $('field-canvas').ondragleave = () => $('field-canvas').classList.remove('over');
  $('field-canvas').ondrop = (e) => {
    e.preventDefault();
    $('field-canvas').classList.remove('over');
    try {
      const data = JSON.parse(e.dataTransfer.getData('text/plain'));
      const target = e.target.closest('[data-index]');
      const to = target ? Number(target.dataset.index) : draft.fields.length;
      if (Object.hasOwn(fieldTypes, data.type)) addField(data.type, to);
      else if (Number.isInteger(data.index) && data.index >= 0 && data.index < draft.fields.length)
        moveField(data.index, Math.min(to, draft.fields.length - 1));
    } catch {}
  };
  function renderApprovers() {
    $('approver-list').innerHTML = draft.approvers
      .map(
        (a, i) =>
          `<div class="approver-row" data-approver="${i}"><span class="step-number">${i + 1}</span><div class="approver-inputs"><input data-key="name" value="${esc(a.name)}" aria-label="第 ${i + 1} 位审批人姓名" placeholder="审批人姓名"><input data-key="id" value="${esc(a.id)}" aria-label="第 ${i + 1} 位审批人编号" placeholder="飞书 user_id"></div><div class="approver-controls"><button data-shift="-1" aria-label="上移审批人">↑</button><button data-shift="1" aria-label="下移审批人">↓</button><button data-remove="true" aria-label="删除审批人">×</button></div></div>`,
      )
      .join('');
  }
  $('approver-list').oninput = (e) => {
    const row = e.target.closest('[data-approver]');
    if (row && e.target.dataset.key) {
      draft.approvers[Number(row.dataset.approver)][e.target.dataset.key] = e.target.value;
      changed();
    }
  };
  $('approver-list').onclick = (e) => {
    const row = e.target.closest('[data-approver]');
    if (!row) return;
    const i = Number(row.dataset.approver);
    if (e.target.dataset.remove) {
      draft.approvers.splice(i, 1);
      changed();
      renderApprovers();
    } else if (e.target.dataset.shift) {
      const j = i + Number(e.target.dataset.shift);
      if (j < 0 || j >= draft.approvers.length) return;
      [draft.approvers[i], draft.approvers[j]] = [draft.approvers[j], draft.approvers[i]];
      changed();
      renderApprovers();
    }
  };
  $('add-approver').onclick = () => {
    if (draft.approvers.length >= 10) return toast('最多配置 10 位审批人');
    draft.approvers.push({ id: '', name: '' });
    changed();
    renderApprovers();
  };
  async function contactsPage(more = false) {
    $('contact-error').textContent = '';
    try {
      const d = await api(
        '/contacts?department_id=' +
          encodeURIComponent($('department-id').value || '0') +
          (more ? '&page_token=' + encodeURIComponent(contactCursor) : ''),
      );
      contacts = more ? contacts.concat(d.data) : d.data;
      contactCursor = d.page_token;
      $('more-contacts').hidden = !d.has_more;
      $('contact-results').innerHTML =
        contacts
          .map(
            (p, i) =>
              `<div class="contact-person"><span>${esc(p.name)}<small class="muted"> ${esc(p.id)}</small></span><button class="quiet" data-person="${i}">添加</button></div>`,
          )
          .join('') || '<p class="muted small">该部门暂无可见人员。</p>';
    } catch (e) {
      $('contact-error').textContent = e.message;
    }
  }
  $('load-contacts').onclick = run(() => contactsPage());
  $('more-contacts').onclick = run(() => contactsPage(true));
  $('contact-results').onclick = (e) => {
    const b = e.target.closest('[data-person]');
    if (!b) return;
    const p = contacts[Number(b.dataset.person)];
    if (draft.approvers.some((a) => a.id === p.id)) return toast('这位审批人已经在流程中');
    if (draft.approvers.length >= 10) return toast('最多配置 10 位审批人');
    draft.approvers.push(p);
    changed();
    renderApprovers();
  };
  async function save() {
    const value = collect();
    const target = slug || $('template-slug').value;
    const r = await api('/templates/' + encodeURIComponent(target), {
      method: 'PUT',
      body: JSON.stringify(value),
    });
    await loadTemplates(r.data.slug);
    $('save-status').textContent = '草稿已保存，发布后才会影响新申请。';
    return r.data.slug;
  }
  $('save-draft').onclick = run(save);
  $('publish').onclick = run(async () => {
    const target = await save();
    const r = await api('/templates/' + target + '/publish', { method: 'POST' });
    await loadTemplates(target);
    $('save-status').textContent = `第 ${r.data.version} 版已发布，已有申请继续使用原来的版本。`;
    toast('模板已发布');
  });
  $('setup-demo').onclick = run(async () => {
    const r = await api('/setup-demo', { method: 'POST' });
    await loadTemplates(r.data.slug);
    toast(r.created ? '示例已发布，可以打开模拟 AI 网站发起申请' : '已打开现有 AI 申请模板');
  });
  async function showIntegration() {
    if (!slug) return;
    const r = await api('/templates/' + slug + '/integration');
    $('integration-url').value = r.data.url;
    $('integration-key').value = r.data.key;
    $('integration-key').type = 'password';
    $('toggle-key').textContent = '显示';
    $('integration-example').textContent =
      'POST ' +
      r.data.url +
      '\nAuthorization: Bearer <调用凭证>\nContent-Type: application/json\n\n' +
      JSON.stringify(r.data.example, null, 2);
    $('integration').hidden = false;
    $('integration').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  $('show-integration').onclick = run(showIntegration);
  $('hide-integration').onclick = () => ($('integration').hidden = true);
  $('toggle-key').onclick = () => {
    $('integration-key').type = $('integration-key').type === 'password' ? 'text' : 'password';
    $('toggle-key').textContent = $('integration-key').type === 'password' ? '显示' : '隐藏';
  };
  $('copy-key').onclick = run(async () => {
    await navigator.clipboard.writeText($('integration-key').value);
    toast('调用凭证已复制');
  });
  $('rotate-key').onclick = run(async () => {
    if (!confirm('更换后旧凭证立即失效。已接入的网站需要更新凭证，确认更换？')) return;
    await api('/templates/' + slug + '/rotate-key', { method: 'POST' });
    await showIntegration();
    toast('调用凭证已更换');
  });
  document.querySelectorAll('[data-tab]').forEach(
    (b) =>
      (b.onclick = run(async () => {
        activeTab = b.dataset.tab;
        document
          .querySelectorAll('[data-tab]')
          .forEach((x) => x.classList.toggle('active', x === b));
        $('templates-view').hidden = activeTab !== 'templates';
        $('requests-view').hidden = activeTab !== 'requests';
        if (activeTab === 'requests') await loadRequests();
      })),
  );
  async function loadRequests() {
    const r = await api(
      '/requests?page=' +
        page +
        '&status=' +
        encodeURIComponent($('request-status').value) +
        '&q=' +
        encodeURIComponent($('request-query').value),
    );
    total = r.total;
    $('request-list').innerHTML = r.data.length
      ? '<table><thead><tr><th>申请人 / 模板</th><th>进度</th><th>结果通知</th><th>提交时间</th></tr></thead><tbody>' +
        r.data
          .map(
            (a) =>
              `<tr><td><button class="record-title" data-request="${a.id}">${esc(a.applicant_name)}</button><span class="record-id">${esc(a.template_slug)} · 第 ${a.template_version} 版</span></td><td>${badge(a.status)}<small class="record-id">第 ${a.current_step} 位审批人</small></td><td>${a.notification_status === 'waiting' ? '—' : badge(a.notification_status)}</td><td>${esc(date(a.created_at))}</td></tr>`,
          )
          .join('') +
        '</tbody></table>'
      : '<div class="empty">暂无申请。打开模拟 AI 网站，提交第一份权限申请。</div>';
    $('page-info').textContent =
      `第 ${page} / ${Math.max(1, Math.ceil(total / 20))} 页 · ${total} 条`;
    $('prev-page').disabled = page <= 1;
    $('next-page').disabled = page * 20 >= total;
  }
  async function showRequest(id) {
    requestId = id;
    const generation = ++detailGeneration;
    const r = await api('/requests/' + id);
    if (generation !== detailGeneration) return;
    renderDetail(r.data);
  }
  function renderDetail(d) {
    const current = d.steps.find((s) => s.position === d.current_step),
      canSim = d.mode === 'mock' && d.status === 'pending' && current?.delivery_status === 'sent';
    $('request-detail').innerHTML =
      `<div class="section-heading"><h2>${esc(d.template_name)}</h2>${badge(d.status)}</div><dl><dt>申请人</dt><dd>${esc(d.applicant.name)}</dd><dt>账号编号</dt><dd>${esc(d.applicant.id)}</dd><dt>模板版本</dt><dd>第 ${d.template_version} 版 · ${d.mode === 'mock' ? '模拟审批' : '飞书审批'}</dd><dt>审批单号</dt><dd>${esc(d.id)}</dd>${d.field_schema
        .filter((f) => d.fields[f.key] !== undefined)
        .map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(d.fields[f.key])}</dd>`)
        .join(
          '',
        )}<dt>结果通知</dt><dd>${d.notification_status === 'waiting' ? '审批结束后发送' : badge(d.notification_status)}</dd></dl><div class="divider"></div><h3>审批进度</h3>${d.steps.map((s) => `<div class="workflow-step ${s.status}"><strong>${s.position}. ${esc(s.approver_name)}</strong> ${badge(s.status)}<p>${s.delivery_status === 'sent' ? '通知已送达' : s.delivery_status === 'failed' ? '通知失败，等待重试' : '尚未通知'}${s.decided_at ? ' · ' + esc(date(s.decided_at)) : ''}</p></div>`).join('')}${canSim ? `<div class="simulation"><strong>模拟第 ${current.position} 位审批人</strong><p class="small muted">以 ${esc(current.approver_name)} 的身份验证当前环节，仅用于测试。</p><div class="actions"><button class="primary" data-decision="approve" data-position="${current.position}" data-actor="${esc(current.approver_id)}">模拟同意</button><button class="secondary danger" data-decision="reject" data-position="${current.position}" data-actor="${esc(current.approver_id)}">模拟驳回</button></div></div>` : ''}${d.deliveries.some((x) => ['retry', 'failed'].includes(x.status)) ? '<button id="retry-delivery" class="secondary">重试失败通知</button>' : ''}<div class="divider"></div><h3>操作记录</h3><ul class="events">${d.events.map((e) => `<li>${esc(e.message)}<small>${esc(e.actor || '系统')} · ${esc(date(e.created_at))}</small></li>`).join('')}</ul>`;
  }
  $('request-list').onclick = run(async (e) => {
    const b = e.target.closest('[data-request]');
    if (b) await showRequest(b.dataset.request);
  });
  $('request-detail').onclick = run(async (e) => {
    const b = e.target.closest('[data-decision]');
    if (b) {
      document.querySelectorAll('[data-decision]').forEach((x) => (x.disabled = true));
      try {
        await api('/requests/' + requestId + '/mock-decision', {
          method: 'POST',
          body: JSON.stringify({
            position: Number(b.dataset.position),
            actor: b.dataset.actor,
            decision: b.dataset.decision,
          }),
        });
        await loadRequests();
        await showRequest(requestId);
      } catch (error) {
        await showRequest(requestId);
        throw error;
      }
    } else if (e.target.id === 'retry-delivery') {
      await api('/requests/' + requestId + '/retry', { method: 'POST' });
      await showRequest(requestId);
    }
  });
  $('refresh-requests').onclick = run(async () => {
    await loadRequests();
    if (requestId) await showRequest(requestId);
  });
  $('search-requests').onclick = run(async () => {
    page = 1;
    await loadRequests();
  });
  $('request-status').onchange = run(async () => {
    page = 1;
    await loadRequests();
  });
  $('request-query').onkeydown = (e) => {
    if (e.key === 'Enter') $('search-requests').click();
  };
  $('prev-page').onclick = run(async () => {
    page--;
    await loadRequests();
  });
  $('next-page').onclick = run(async () => {
    page++;
    await loadRequests();
  });
  setInterval(async () => {
    if (key && activeTab === 'requests' && !document.hidden)
      try {
        await loadRequests();
        if (requestId) await showRequest(requestId);
      } catch {}
  }, 10000);
  window.addEventListener('beforeunload', (e) => {
    if (key && dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
})();
