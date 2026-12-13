(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const labels = {
    pending: '待审批',
    approved: '已通过',
    rejected: '已驳回',
    delivery_failed: '送达失败',
  };
  const eventLabels = {
    'approval.created': '提交申请',
    'card.delivered': '卡片送达',
    'card.delivery_failed': '送达失败',
    'approval.approved': '审批通过',
    'approval.rejected': '审批驳回',
    'callback.duplicate': '重复回调',
    'callback.failed': '回调未完成',
    'card.synced': '卡片已同步',
    'card.sync_failed': '卡片同步失败',
  };
  const esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const badge = (s) =>
    '<span class="badge ' +
    (Object.hasOwn(labels, s) ? s : '') +
    '">' +
    esc(labels[s] || s || '未知') +
    '</span>';
  let key = '',
    view = 'approvals',
    status = '',
    query = '',
    page = 1,
    totalPages = 1,
    selected = '',
    busy = false,
    listVersion = 0,
    detailVersion = 0,
    controller = null,
    searchTimer,
    toastTimer;
  function date(v, full = false) {
    if (!v) return '—';
    const raw = String(v);
    const d = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
    if (Number.isNaN(d.getTime())) return raw;
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(full ? { second: '2-digit' } : {}),
    }).format(d);
  }
  function toast(text) {
    $('toast').textContent = text;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($('toast').hidden = true), 2800);
  }
  function signOut(message = '') {
    key = '';
    selected = '';
    detailVersion++;
    listVersion++;
    controller?.abort();
    $('admin-key').value = '';
    $('login').hidden = false;
    $('app').hidden = true;
    $('logout').hidden = true;
    $('table-region').replaceChildren();
    $('detail').innerHTML =
      '<div class="detail-heading">审批详情</div><div class="detail-placeholder">选择一条审批，查看详情</div>';
    $('login-error').textContent = message;
    $('service').textContent = '管理员工作台';
    for (const s of ['total', ...Object.keys(labels)]) $('count-' + s).textContent = '—';
  }
  async function api(path, signal) {
    const response = await fetch(path, {
      headers: { Authorization: 'Bearer ' + key },
      cache: 'no-store',
      signal,
    });
    if (response.status === 401) {
      signOut('密钥无效或已更新，请重新验证。');
      throw Error('请重新验证管理员身份');
    }
    const body = await response.json();
    if (!response.ok)
      throw Error(
        response.status === 404
          ? '审批记录不存在'
          : response.status === 500
            ? '暂时无法读取记录，请稍后重试。'
            : '读取失败，请重试。',
      );
    return body;
  }
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    key = $('admin-key').value.trim();
    if (!key) return;
    $('login-button').disabled = true;
    $('login-button').textContent = '正在验证…';
    $('login-error').textContent = '';
    try {
      await api('/api/dashboard/session');
      $('admin-key').value = '';
      $('login').hidden = true;
      $('app').hidden = false;
      $('logout').hidden = false;
      view = 'approvals';
      status = '';
      query = '';
      page = 1;
      selected = '';
      $('search').value = '';
      updateControls();
      await load();
    } catch (error) {
      $('login-error').textContent = error.message;
      if (!$('app').hidden) signOut(error.message);
    } finally {
      $('login-button').disabled = false;
      $('login-button').textContent = '验证并进入';
    }
  });
  $('logout').addEventListener('click', () => signOut());
  function updateControls() {
    document
      .querySelectorAll('[data-status]')
      .forEach((el) => el.setAttribute('aria-pressed', String(el.dataset.status === status)));
    document
      .querySelectorAll('[data-view]')
      .forEach((el) => el.setAttribute('aria-selected', String(el.dataset.view === view)));
    $('record-panel').setAttribute(
      'aria-labelledby',
      view === 'approvals' ? 'records-tab' : 'events-tab',
    );
  }
  function renderRows(rows) {
    if (!rows.length) {
      $('table-region').innerHTML =
        '<div class="empty"><svg class="icon"><use href="#i-file"/></svg><strong>' +
        (view === 'events' ? '暂无操作日志' : '没有找到审批记录') +
        '</strong><p>' +
        (view === 'events'
          ? '新的申请、送达和审批处理会在这里留下记录。'
          : '尝试其他关键词或切换状态筛选。') +
        '</p></div>';
      return;
    }
    if (view === 'approvals') {
      $('table-region').innerHTML =
        '<table><thead><tr><th scope="col">审批申请</th><th scope="col">申请人</th><th scope="col">状态</th><th scope="col" class="date-col">提交时间</th></tr></thead><tbody>' +
        rows
          .map(
            (r) =>
              '<tr' +
              (r.id === selected ? ' class="selected"' : '') +
              '><td><button class="row-title" data-id="' +
              esc(r.id) +
              '">' +
              esc(r.title) +
              '</button><div class="row-id">' +
              esc(r.id.slice(0, 8)) +
              '</div></td><td class="name-cell">' +
              esc(r.applicant) +
              '</td><td>' +
              badge(r.status) +
              '</td><td class="date date-col">' +
              esc(date(r.created_at)) +
              '</td></tr>',
          )
          .join('') +
        '</tbody></table>';
    } else {
      $('table-region').innerHTML =
        '<table><thead><tr><th scope="col">事件 / 审批申请</th><th scope="col">记录内容</th><th scope="col" class="event-actor">操作人</th><th scope="col">时间</th></tr></thead><tbody>' +
        rows
          .map(
            (r) =>
              '<tr' +
              (r.approval_id === selected ? ' class="selected"' : '') +
              '><td><button class="row-title" data-id="' +
              esc(r.approval_id) +
              '">' +
              esc(eventLabels[r.event_type] || r.event_type) +
              '</button><span class="event-type">' +
              esc(r.title || r.approval_id || '审批记录') +
              '</span></td><td>' +
              esc(r.message) +
              '</td><td class="event-actor">' +
              esc(r.actor || '系统') +
              '</td><td class="date">' +
              esc(date(r.created_at, true)) +
              '</td></tr>',
          )
          .join('') +
        '</tbody></table>';
    }
  }
  async function load() {
    if (!key) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const version = ++listVersion;
    busy = true;
    $('refresh').disabled = true;
    $('table-region').setAttribute('aria-busy', 'true');
    $('refresh').querySelector('svg').classList.add('busy-icon');
    try {
      const params = new URLSearchParams({ page: String(page) });
      if (status) params.set('status', status);
      if (query) params.set('q', query);
      const result = await api('/api/dashboard/' + view + '?' + params, signal);
      if (version !== listVersion) return;
      totalPages = Math.max(1, Math.ceil(result.total / result.page_size));
      if (page > totalPages) {
        page = totalPages;
        await load();
        return;
      }
      renderRows(result.data);
      if (result.summary)
        for (const s of ['total', ...Object.keys(labels)])
          $('count-' + s).textContent = Number(result.summary[s] || 0).toLocaleString('zh-CN');
      $('result-count').textContent =
        '共 ' + result.total + ' 条' + (view === 'events' ? '日志' : '审批');
      $('page-number').textContent = page + ' / ' + totalPages;
      $('prev').disabled = page <= 1;
      $('next').disabled = page >= totalPages;
      $('load-error').hidden = true;
      $('service').textContent = '服务正常';
      $('last-updated').textContent =
        '更新于 ' +
        new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }).format(new Date());
      if (selected) await showDetail(selected, false);
    } catch (error) {
      if (error.name === 'AbortError' || version !== listVersion) return;
      if (key) {
        $('load-error').textContent = error.message + ' 当前记录可能不是最新状态。';
        $('load-error').hidden = false;
        $('service').textContent = '连接待恢复';
      }
    } finally {
      if (version === listVersion) {
        busy = false;
        $('refresh').disabled = false;
        $('refresh').querySelector('svg').classList.remove('busy-icon');
        $('table-region').setAttribute('aria-busy', 'false');
      }
    }
  }
  async function showDetail(id, focus = true) {
    if (!id) return;
    selected = id;
    const version = ++detailVersion;
    document
      .querySelectorAll('tbody tr')
      .forEach((row) =>
        row.classList.toggle('selected', row.querySelector('[data-id]')?.dataset.id === id),
      );
    if (focus)
      $('detail').innerHTML =
        '<div class="detail-heading">审批详情</div><div class="detail-placeholder">正在读取详情…</div>';
    try {
      const result = await api('/api/dashboard/approvals/' + encodeURIComponent(id));
      if (version !== detailVersion || !key) return;
      const r = result.data;
      const existing = result.events || [];
      const timeline = [...existing];
      // Derived state is labelled separately from captured events; do not invent historical logs.
      let historical = '';
      if (!existing.length) {
        historical =
          '<div class="history-note">该审批暂无详细事件日志，以下节点根据已有审批记录展示。</div>';
        timeline.push({ created_at: r.created_at, message: '提交审批申请', actor: r.applicant });
        if (r.message_id)
          timeline.push({ message: '已保存飞书消息编号（历史记录未保存送达时间）' });
        if (r.decided_at)
          timeline.push({
            created_at: r.decided_at,
            message: labels[r.status] || r.status,
            actor: r.approver_user_id,
          });
        timeline.sort((a, b) =>
          String(b.created_at || '').localeCompare(String(a.created_at || '')),
        );
      }
      $('detail').innerHTML =
        '<div class="detail-heading">审批详情<button id="close-detail" class="quiet" aria-label="关闭审批详情">关闭</button></div><h2>' +
        esc(r.title) +
        '</h2>' +
        badge(r.status) +
        '<dl><dt>申请人</dt><dd>' +
        esc(r.applicant) +
        '</dd><dt>审批人标识</dt><dd>' +
        esc(r.approver_user_id || '—') +
        '</dd><dt>审批单号</dt><dd class="detail-id"><code>' +
        esc(r.id) +
        '</code><button class="quiet copy-btn" id="copy-id" aria-label="复制审批单号"><svg class="icon"><use href="#i-copy"/></svg></button></dd><dt>提交时间</dt><dd>' +
        esc(date(r.created_at, true)) +
        '</dd><dt>处理时间</dt><dd>' +
        esc(date(r.decided_at, true)) +
        '</dd><dt>飞书消息编号</dt><dd>' +
        esc(r.message_id || '尚未送达') +
        '</dd></dl><div class="timeline-title">处理时间线<span class="sub">' +
        (existing.length ? '最近 ' + existing.length + ' 条' : '历史状态') +
        '</span></div><ol class="timeline">' +
        timeline
          .map(
            (t) =>
              '<li><p>' +
              esc(t.message) +
              '</p>' +
              (t.created_at ? '<time>' + esc(date(t.created_at, true)) + '</time>' : '') +
              (t.actor ? '<small>操作人：' + esc(t.actor) + '</small>' : '') +
              '</li>',
          )
          .join('') +
        '</ol>' +
        historical;
      $('copy-id').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(r.id);
          toast('审批单号已复制');
        } catch {
          toast('无法复制，请选中审批单号手动复制');
        }
      });
      $('close-detail').addEventListener('click', () => {
        selected = '';
        detailVersion++;
        $('detail').innerHTML =
          '<div class="detail-heading">审批详情</div><div class="detail-placeholder">选择一条审批，查看详情和处理时间线</div>';
        document
          .querySelectorAll('tbody tr.selected')
          .forEach((e) => e.classList.remove('selected'));
      });
      if (focus && window.innerWidth <= 800)
        $('detail').scrollIntoView({
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
          block: 'start',
        });
    } catch (error) {
      if (version === detailVersion && key)
        $('detail').innerHTML =
          '<div class="detail-heading">审批详情</div><p class="history-note">' +
          esc(error.message) +
          ' 请重新选择记录。</p>';
    }
  }
  $('table-region').addEventListener('click', (e) => {
    const button = e.target.closest('[data-id]');
    if (button) showDetail(button.dataset.id);
  });
  document.querySelectorAll('[data-status]').forEach((el) =>
    el.addEventListener('click', () => {
      status = el.dataset.status;
      page = 1;
      updateControls();
      load();
    }),
  );
  document.querySelectorAll('[data-view]').forEach((el) =>
    el.addEventListener('click', () => {
      view = el.dataset.view;
      page = 1;
      updateControls();
      load();
    }),
  );
  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(searchTimer);
    query = $('search').value.trim();
    page = 1;
    load();
  });
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = $('search').value.trim();
      page = 1;
      load();
    }, 350);
  });
  $('prev').addEventListener('click', () => {
    if (page > 1) {
      page--;
      load();
    }
  });
  $('next').addEventListener('click', () => {
    if (page < totalPages) {
      page++;
      load();
    }
  });
  $('refresh').addEventListener('click', load);
  setInterval(() => {
    if (key && $('auto-refresh').checked && !document.hidden && !busy) load();
  }, 30000);
})();
