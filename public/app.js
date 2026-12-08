/* Giao diện quản trị gửi email marketing */
(function () {
  'use strict';
  const P = window.EmailParser;
  const W = window.WordFix;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtNum = (n) => Number(n || 0).toLocaleString('vi-VN');
  const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString('vi-VN', { hour12: false }) : '');
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* bỏ qua */ } },
  };
  const debounce = (fn, ms = 350) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const STATUS = {
    draft: ['Nháp', 'gray'], running: ['Đang gửi', 'green'], paused: ['Tạm dừng', 'amber'], completed: ['Hoàn thành', 'blue'],
    pending: ['Chờ gửi', 'gray'], sent: ['Đã gửi', 'green'], failed: ['Lỗi', 'red'], skipped: ['Bỏ qua', 'amber'],
  };
  const badge = (st) => { const [t, c] = STATUS[st] || [st, 'gray']; return `<span class="badge ${c}">${esc(t)}</span>`; };

  // ------------------------------------------------------------------ API
  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: { 'x-requested-with': 'fetch' }, credentials: 'same-origin' };
    if (opts.body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch { /* bỏ qua */ }
    if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Phiên đăng nhập đã hết hạn'); }
    if (!res.ok) throw new Error((data && data.error) || `Lỗi ${res.status}`);
    return data;
  }

  let toastTimer;
  function toast(msg, type = 'ok') {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = 'toast'), type === 'err' ? 6000 : 3000);
  }
  const fail = (e) => toast(e.message || String(e), 'err');

  function pager(el, total, page, size, go) {
    const pages = Math.max(1, Math.ceil(total / size));
    if (pages <= 1) { el.innerHTML = total ? `<span class="muted small">${fmtNum(total)} mục</span>` : ''; return; }
    el.innerHTML = `<button class="btn sm" ${page <= 1 ? 'disabled' : ''} data-p="${page - 1}">‹</button>
      <span class="small">Trang ${page}/${pages} · ${fmtNum(total)} mục</span>
      <button class="btn sm" ${page >= pages ? 'disabled' : ''} data-p="${page + 1}">›</button>`;
    $$('button', el).forEach((b) => (b.onclick = () => go(Number(b.dataset.p))));
  }

  // ------------------------------------------------------------------ Đăng nhập & điều hướng
  function showLogin() {
    $('#app').classList.add('hidden');
    $('#login').classList.remove('hidden');
    $('#loginPass').focus();
  }
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#loginErr').textContent = '';
    try {
      await api('/api/login', { method: 'POST', body: { password: $('#loginPass').value } });
      $('#loginPass').value = '';
      $('#login').classList.add('hidden');
      boot();
    } catch (err) { $('#loginErr').textContent = err.message; }
  };
  $('#logoutBtn').onclick = async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); showLogin(); };

  let lists = [];
  async function refreshLists() { lists = await api('/api/lists'); return lists; }

  let stopPolling = null;
  // Trang tự làm mới không chạy khi tab bị ẩn; quay lại tab thì làm mới ngay
  let onVisible = null;
  document.addEventListener('visibilitychange', () => { if (!document.hidden && onVisible) onVisible(); });
  async function route() {
    if (dirty && currentCampaign && !location.hash.startsWith('#campaigns/' + currentCampaign.id)) {
      if (!confirm('Chiến dịch có thay đổi chưa lưu. Rời trang?')) { history.replaceState(null, '', '#campaigns/' + currentCampaign.id); return; }
      dirty = false;
    }
    const [tab, id] = (location.hash.slice(1) || 'campaigns').split('/');
    $$('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
    $$('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== 'tab-' + tab));
    if (stopPolling) { stopPolling(); stopPolling = null; }
    try {
      if (tab === 'campaigns') id ? await openCampaign(Number(id)) : await showCampaignList();
      else if (tab === 'lists') await showLists(id ? Number(id) : null);
      else if (tab === 'blocked') await loadBlocked(1);
      else if (tab === 'settings') await loadSettings();
    } catch (e) { fail(e); }
  }
  window.addEventListener('hashchange', route);

  async function boot() {
    const me = await api('/api/me').catch((e) => { $('#loginErr').textContent = e.message; return { authed: false }; });
    if (!me.authed) return showLogin();
    $('#app').classList.remove('hidden');
    route();
  }

  // ================================================================== CẤU HÌNH
  const sf = $('#settingsForm');
  async function loadSettings() {
    const s = await api('/api/settings');
    for (const el of sf.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox') el.checked = s[el.name] !== '0';
      else if (el.name !== 'smtp_pass') el.value = s[el.name] ?? '';
    }
    sf.smtp_pass.value = '';
    sf.smtp_pass.placeholder = s.has_password ? '•••••••• (đã lưu, để trống nếu không đổi)' : 'Nhập mật khẩu email';
    $('#passHint').textContent = s.has_password ? 'Mật khẩu được mã hóa AES-GCM trước khi lưu vào cơ sở dữ liệu.' : '';
  }
  function settingsValues() {
    const o = {};
    for (const el of sf.elements) {
      if (!el.name) continue;
      o[el.name] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value;
    }
    return o;
  }
  sf.smtp_security.onchange = () => {
    const p = { ssl: '465', starttls: '587', none: '587' }[sf.smtp_security.value];
    if (['465', '587', '25', ''].includes(sf.smtp_port.value)) sf.smtp_port.value = p;
  };
  sf.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', { method: 'PUT', body: settingsValues() });
      $('#settingsMsg').textContent = '✓ Đã lưu';
      toast('Đã lưu cấu hình');
      await loadSettings();
    } catch (err) { fail(err); }
  };
  $('#testConnBtn').onclick = async () => {
    const log = $('#connLog');
    log.classList.remove('hidden');
    log.textContent = 'Đang kết nối…';
    try {
      const r = await api('/api/settings/test', { method: 'POST', body: settingsValues() });
      log.textContent = (r.ok ? '✅ Kết nối và đăng nhập thành công!\n\n' : '❌ ' + r.error + '\n\n') + (r.log || []).join('\n');
      log.className = 'log ' + (r.ok ? 'ok' : 'bad');
    } catch (err) { log.textContent = '❌ ' + err.message; }
  };

  // ================================================================== NGƯỜI NHẬN
  let curList = null, recPage = 1;
  async function showLists(id) {
    await refreshLists();
    const nav = $('#listNav');
    nav.innerHTML = lists.map((l) => `<li><a href="#lists/${l.id}" class="${l.id === id ? 'active' : ''}"><span>${esc(l.name)}</span><span class="muted small">${fmtNum(l.count)}</span></a></li>`).join('')
      || '<li class="muted small">Chưa có danh sách nào</li>';
    curList = lists.find((l) => l.id === id) || null;
    if (!curList && lists.length && !id) { location.hash = '#lists/' + lists[0].id; return; }
    $('#listEmpty').classList.toggle('hidden', !!curList);
    $('#listDetail').classList.toggle('hidden', !curList);
    if (!curList) return;
    $('#listName').value = curList.name;
    $('#listCount').textContent = fmtNum(curList.count) + ' email';
    $('#exportBtn').href = `/api/lists/${curList.id}/export`;
    $('#recSearch').value = '';
    await loadRecipients(1);
  }
  $('#newListBtn').onclick = async () => {
    const name = prompt('Tên danh sách mới:', 'Danh sách ' + new Date().toLocaleDateString('vi-VN'));
    if (name == null) return;
    try { const r = await api('/api/lists', { method: 'POST', body: { name } }); location.hash = '#lists/' + r.id; } catch (e) { fail(e); }
  };
  $('#listName').onchange = async () => {
    try { await api('/api/lists/' + curList.id, { method: 'PUT', body: { name: $('#listName').value } }); toast('Đã đổi tên'); showLists(curList.id); } catch (e) { fail(e); }
  };
  $('#deleteListBtn').onclick = async () => {
    if (!confirm(`Xóa danh sách "${curList.name}" cùng ${fmtNum(curList.count)} email?`)) return;
    try { await api('/api/lists/' + curList.id, { method: 'DELETE' }); location.hash = '#lists'; toast('Đã xóa danh sách'); } catch (e) { fail(e); }
  };

  function fieldsText(f) {
    try { f = typeof f === 'string' ? JSON.parse(f) : f; } catch { f = {}; }
    return Object.entries(f || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
  }
  let recRowsCache = [];
  async function loadRecipients(page) {
    recPage = page;
    const q = $('#recSearch').value.trim();
    const r = await api(`/api/lists/${curList.id}/recipients?page=${page}&size=50&q=${encodeURIComponent(q)}`);
    recRowsCache = r.rows;
    $('#recRows').innerHTML = r.rows.map((x) => `<tr data-id="${x.id}">
        <td><input type="checkbox" class="rec-cb" value="${x.id}"></td>
        <td>${esc(x.email)} ${x.blocked ? '<span class="badge red" title="Nằm trong danh sách chặn / đã hủy đăng ký">chặn</span>' : ''}</td>
        <td>${esc(x.name)}</td>
        <td class="muted small ellipsis" title="${esc(fieldsText(x.fields))}">${esc(fieldsText(x.fields))}</td>
        <td class="nowrap"><button class="icon-btn" data-edit="${x.id}" title="Sửa">✎</button><button class="icon-btn" data-del="${x.id}" title="Xóa">🗑</button></td>
      </tr>`).join('') || `<tr><td colspan="5" class="empty">${q ? 'Không tìm thấy' : 'Danh sách trống — bấm "Nhập từ file / dán" để thêm email'}</td></tr>`;
    pager($('#recPager'), r.total, r.page, r.size, loadRecipients);
    $('#recAll').checked = false;
    updateBulk();
  }
  $('#recSearch').oninput = debounce(() => loadRecipients(1).catch(fail));
  const selectedIds = () => $$('.rec-cb:checked').map((c) => Number(c.value));
  function updateBulk() {
    const n = selectedIds().length;
    $('#deleteSelectedBtn').classList.toggle('hidden', !n);
    $('#blockSelectedBtn').classList.toggle('hidden', !n);
    $('#deleteSelectedBtn').textContent = `Xóa ${n} mục đã chọn`;
    $('#blockSelectedBtn').textContent = `Chặn ${n} mục`;
  }
  $('#recAll').onchange = () => { $$('.rec-cb').forEach((c) => (c.checked = $('#recAll').checked)); updateBulk(); };
  $('#recRows').addEventListener('change', (e) => { if (e.target.classList.contains('rec-cb')) updateBulk(); });
  $('#recRows').addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-edit]'), del = e.target.closest('[data-del]');
    if (ed) openRecDialog(recRowsCache.find((x) => x.id === Number(ed.dataset.edit)));
    if (del) {
      const x = recRowsCache.find((r) => r.id === Number(del.dataset.del));
      if (!confirm(`Xóa ${x.email}?`)) return;
      try { await api('/api/recipients/delete', { method: 'POST', body: { ids: [x.id] } }); await loadRecipients(recPage); refreshListCount(); } catch (err) { fail(err); }
    }
  });
  $('#deleteSelectedBtn').onclick = async () => {
    const ids = selectedIds();
    if (!confirm(`Xóa ${ids.length} email đã chọn?`)) return;
    try { await api('/api/recipients/delete', { method: 'POST', body: { ids } }); toast(`Đã xóa ${ids.length} email`); await loadRecipients(recPage); refreshListCount(); } catch (e) { fail(e); }
  };
  $('#blockSelectedBtn').onclick = async () => {
    const ids = new Set(selectedIds());
    const emails = recRowsCache.filter((r) => ids.has(r.id)).map((r) => r.email);
    try { await api('/api/suppressions', { method: 'POST', body: { emails } }); toast(`Đã chặn ${emails.length} email`); await loadRecipients(recPage); } catch (e) { fail(e); }
  };
  async function refreshListCount() {
    await refreshLists();
    const l = lists.find((x) => x.id === curList.id);
    if (l) { curList = l; $('#listCount').textContent = fmtNum(l.count) + ' email'; }
    const a = $(`#listNav a[href="#lists/${curList.id}"] .small`);
    if (a && l) a.textContent = fmtNum(l.count);
  }

  // Sửa / thêm 1 người nhận
  let editingRec = null;
  function openRecDialog(rec) {
    editingRec = rec || null;
    const f = $('#recForm');
    $('#recDialogTitle').textContent = rec ? 'Sửa người nhận' : 'Thêm người nhận';
    f.email.value = rec ? rec.email : '';
    f.name.value = rec ? rec.name : '';
    let fields = {};
    try { fields = rec ? JSON.parse(rec.fields || '{}') : {}; } catch { /* bỏ qua */ }
    f.fields.value = Object.entries(fields).map(([k, v]) => `${k} = ${v}`).join('\n');
    $('#recMsg').textContent = '';
    $('#recDialog').showModal();
    f.email.focus();
  }
  $('#addRecipientBtn').onclick = () => openRecDialog(null);
  $('#recForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const fields = {};
    f.fields.value.split('\n').forEach((line) => {
      const i = line.search(/[=:]/);
      if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    const body = { email: f.email.value, name: f.name.value, fields };
    try {
      if (editingRec) await api('/api/recipients/' + editingRec.id, { method: 'PUT', body });
      else await api(`/api/lists/${curList.id}/recipients`, { method: 'POST', body });
      $('#recDialog').close();
      toast('Đã lưu');
      await loadRecipients(editingRec ? recPage : recPage);
      refreshListCount();
    } catch (err) { $('#recMsg').textContent = err.message; }
  };

  // ------------------------------------------------------------------ Nhập danh sách
  const imp = { source: null, maps: [], sheet: 'all', records: [] };
  $('#importBtn').onclick = () => {
    imp.source = null;
    $('#importStep1').classList.remove('hidden');
    $('#importStep2').classList.add('hidden');
    $('#importConfirm').disabled = true;
    $('#importProgress').textContent = '';
    $('#importPaste').value = '';
    $('#importFile').value = '';
    $('#importDialog').showModal();
  };
  $('#importBack').onclick = () => { $('#importStep1').classList.remove('hidden'); $('#importStep2').classList.add('hidden'); $('#importConfirm').disabled = true; };
  async function importFromFile(file) {
    $('#importProgress').textContent = 'Đang đọc file…';
    try { setImportSource(await P.readFile(file), file.name); } catch (e) { fail(e); $('#importProgress').textContent = ''; }
  }
  $('#importFile').onchange = (e) => e.target.files[0] && importFromFile(e.target.files[0]);
  const dz = $('#dropZone');
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('over'); };
  dz.ondragleave = () => dz.classList.remove('over');
  dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) importFromFile(f); };
  $('#parsePasteBtn').onclick = () => {
    const t = $('#importPaste').value;
    if (!t.trim()) return toast('Hãy dán nội dung trước', 'err');
    setImportSource(P.textToSource(t, 'Dán'), 'nội dung dán');
  };

  function setImportSource(src, label) {
    imp.source = src;
    imp.label = label;
    imp.maps = src.tables.map((t) => P.analyze(t.rows));
    const withEmail = src.tables.map((t, i) => i).filter((i) => imp.maps[i].emailCol >= 0 && P.fromTable(src.tables[i].rows, imp.maps[i]).records.length);
    imp.sheet = withEmail.length === 1 ? String(withEmail[0]) : src.tables.length === 1 ? '0' : 'all';
    const sel = $('#mapSheet');
    sel.innerHTML = (src.tables.length > 1 ? '<option value="all">Tất cả sheet</option>' : '') + src.tables.map((t, i) => `<option value="${i}">${esc(t.name)} (${t.rows.length} dòng)</option>`).join('');
    sel.value = imp.sheet;
    $('#importStep1').classList.add('hidden');
    $('#importStep2').classList.remove('hidden');
    renderMapping();
    recomputeImport();
  }
  function renderMapping() {
    const src = imp.source;
    $('#mappingRow').classList.toggle('hidden', !src.tables.length);
    if (!src.tables.length) return;
    const single = imp.sheet !== 'all';
    $$('#mapEmail, #mapName, #mapHeader').forEach((el) => (el.disabled = !single));
    if (!single) return;
    const m = imp.maps[Number(imp.sheet)];
    const cols = Array.from({ length: m.width }, (_, c) => `<option value="${c}">${esc(P.columnLabel(m, c))}</option>`).join('');
    $('#mapEmail').innerHTML = '<option value="-1">(tự tìm)</option>' + cols;
    $('#mapName').innerHTML = '<option value="-1">(không có)</option>' + (m.nameCol2 >= 0 ? `<option value="combo">${esc(P.columnLabel(m, m.nameCol))} + ${esc(P.columnLabel(m, m.nameCol2))}</option>` : '') + cols;
    $('#mapEmail').value = String(m.emailCol);
    $('#mapName').value = m.nameCol2 >= 0 ? 'combo' : String(m.nameCol);
    $('#mapHeader').checked = m.headerIdx >= 0;
  }
  $('#mapSheet').onchange = () => { imp.sheet = $('#mapSheet').value; renderMapping(); recomputeImport(); };
  $('#mapEmail').onchange = () => { imp.maps[Number(imp.sheet)].emailCol = Number($('#mapEmail').value); recomputeImport(); };
  $('#mapName').onchange = () => {
    const m = imp.maps[Number(imp.sheet)];
    const v = $('#mapName').value;
    if (v === 'combo') return recomputeImport();
    m.nameCol = Number(v);
    m.nameCol2 = -1;
    recomputeImport();
  };
  $('#mapHeader').onchange = () => {
    const i = Number(imp.sheet);
    const m = imp.maps[i];
    const rows = imp.source.tables[i].rows.filter((r) => r.some((c) => String(c).trim()));
    if ($('#mapHeader').checked) {
      m.headerIdx = Math.max(0, m.headerIdx);
      m.headers = Array.from({ length: m.width }, (_, c) => String(rows[m.headerIdx][c] ?? '').trim());
    } else {
      m.headerIdx = -1;
      m.headers = new Array(m.width).fill('');
    }
    renderMapping();
    recomputeImport();
  };

  function recomputeImport() {
    const src = imp.source;
    let res;
    if (src.tables.length) {
      const idx = imp.sheet === 'all' ? src.tables.map((_, i) => i) : [Number(imp.sheet)];
      res = { records: [], invalid: [], fixed: 0 };
      for (const i of idx) {
        const r = P.fromTable(src.tables[i].rows, imp.maps[i]);
        res.records.push(...r.records);
        res.invalid.push(...r.invalid);
        res.fixed += r.fixed;
      }
    } else res = P.fromText(src.text || '');
    const d = P.dedupe(res.records);
    imp.records = d.records;
    $('#importSummary').innerHTML = `
      <span class="pill green">${fmtNum(d.records.length)} email hợp lệ</span>
      ${d.duplicates ? `<span class="pill amber">${fmtNum(d.duplicates)} trùng lặp (đã gộp)</span>` : ''}
      ${res.invalid.length ? `<span class="pill red">${fmtNum(res.invalid.length)} dòng không có email hợp lệ</span>` : ''}
      ${res.fixed ? `<span class="pill blue">tự sửa ${fmtNum(res.fixed)} lỗi gõ tên miền</span>` : ''}
      <span class="muted small">từ ${esc(imp.label)}</span>`;
    const keys = [...new Set(d.records.slice(0, 200).flatMap((r) => Object.keys(r.fields)))].slice(0, 6);
    $('#previewHead').innerHTML = `<tr><th>#</th><th>Email</th><th>Tên</th>${keys.map((k) => `<th>{{${esc(k)}}}</th>`).join('')}</tr>`;
    $('#previewRows').innerHTML = d.records.slice(0, 100).map((r, i) => `<tr><td class="muted">${i + 1}</td><td>${esc(r.email)}</td><td>${esc(r.name)}</td>${keys.map((k) => `<td>${esc(r.fields[k] ?? '')}</td>`).join('')}</tr>`).join('')
      + (d.records.length > 100 ? `<tr><td colspan="${3 + keys.length}" class="muted center">… và ${fmtNum(d.records.length - 100)} email khác</td></tr>` : '');
    const ib = $('#invalidBox');
    ib.classList.toggle('hidden', !res.invalid.length);
    $('summary', ib).textContent = `Xem ${res.invalid.length} dòng bị bỏ qua`;
    $('#invalidList').textContent = res.invalid.slice(0, 500).join('\n') + (res.invalid.length > 500 ? '\n…' : '');
    $('#importConfirm').disabled = !d.records.length;
    $('#importConfirm').textContent = `Nhập ${fmtNum(d.records.length)} email vào "${curList ? curList.name : ''}"`;
    $('#importProgress').textContent = '';
  }
  $('#importConfirm').onclick = async () => {
    const recs = imp.records, mode = $('#importMode').value;
    const btn = $('#importConfirm');
    btn.disabled = true;
    const tot = { inserted: 0, existing: 0, invalid: 0 };
    try {
      for (let i = 0; i < recs.length; i += 500) {
        $('#importProgress').textContent = `Đang lưu ${fmtNum(Math.min(i + 500, recs.length))}/${fmtNum(recs.length)}…`;
        const r = await api(`/api/lists/${curList.id}/import`, { method: 'POST', body: { rows: recs.slice(i, i + 500), mode } });
        tot.inserted += r.inserted; tot.existing += r.existing; tot.invalid += r.invalid;
      }
      $('#importDialog').close();
      toast(`Đã thêm ${fmtNum(tot.inserted)} email mới` + (tot.existing ? `, ${fmtNum(tot.existing)} email đã có sẵn ${mode === 'update' ? '(đã cập nhật)' : '(bỏ qua)'}` : ''));
      await showLists(curList.id);
    } catch (e) { fail(e); $('#importProgress').textContent = ''; btn.disabled = false; }
  };

  // ================================================================== DANH SÁCH CHẶN
  let blockPage = 1;
  async function loadBlocked(page) {
    blockPage = page;
    const q = $('#blockSearch').value.trim();
    const r = await api(`/api/suppressions?page=${page}&q=${encodeURIComponent(q)}`);
    $('#blockCount').textContent = fmtNum(r.total);
    const reason = { manual: 'Chặn thủ công', unsubscribe: 'Tự hủy đăng ký', bounce: 'Email lỗi' };
    $('#blockRows').innerHTML = r.rows.map((x) => `<tr><td>${esc(x.email)}</td><td>${esc(reason[x.reason] || x.reason)}</td><td class="small muted">${fmtTime(x.created_at)}</td>
      <td><button class="icon-btn" data-unblock="${esc(x.email)}" title="Bỏ chặn">✕</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">Chưa có email nào bị chặn</td></tr>';
    pager($('#blockPager'), r.total, r.page, r.size, loadBlocked);
  }
  $('#blockSearch').oninput = debounce(() => loadBlocked(1).catch(fail));
  $('#blockRows').onclick = async (e) => {
    const b = e.target.closest('[data-unblock]');
    if (!b) return;
    try { await api('/api/suppressions/delete', { method: 'POST', body: { emails: [b.dataset.unblock] } }); loadBlocked(blockPage); } catch (err) { fail(err); }
  };
  async function addBlocked(emails) {
    if (!emails.length) return toast('Không tìm thấy email hợp lệ', 'err');
    let added = 0;
    for (let i = 0; i < emails.length; i += 5000) {
      const r = await api('/api/suppressions', { method: 'POST', body: { emails: emails.slice(i, i + 5000) } });
      added += r.added;
    }
    $('#blockMsg').textContent = `✓ Đã chặn ${fmtNum(added)} email`;
    loadBlocked(1);
  }
  $('#blockAddBtn').onclick = async () => {
    const emails = P.dedupe(P.fromText($('#blockInput').value.replace(/[,;\s]+/g, '\n')).records).records.map((r) => r.email);
    try { await addBlocked(emails); $('#blockInput').value = ''; } catch (e) { fail(e); }
  };
  $('#blockFile').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const src = await P.readFile(f);
      let recs = [];
      if (src.tables.length) src.tables.forEach((t) => recs.push(...P.fromTable(t.rows, P.analyze(t.rows)).records));
      else recs = P.fromText(src.text).records;
      await addBlocked(P.dedupe(recs).records.map((r) => r.email));
    } catch (err) { fail(err); }
    e.target.value = '';
  };

  // ================================================================== CHIẾN DỊCH
  async function showCampaignList() {
    $('#campaignListView').classList.remove('hidden');
    $('#campaignView').classList.add('hidden');
    currentCampaign = null;
    const render = async () => {
      const cs = await api('/api/campaigns');
      $('#campaignList').innerHTML = cs.map((c) => {
        const pct = c.total ? Math.round((100 * (c.total - c.pending)) / c.total) : 0;
        return `<a class="card" href="#campaigns/${c.id}">
          <div class="row-between"><b>${esc(c.name)}</b>${badge(c.status)}</div>
          <div class="muted small ellipsis">${esc(c.subject) || '<i>(chưa có tiêu đề)</i>'}</div>
          <div class="progress sm"><div style="width:${pct}%"></div></div>
          <div class="small">${c.total ? `Đã gửi <b>${fmtNum(c.sent)}</b>/${fmtNum(c.total)}${c.failed ? ` · <span class="red-t">${fmtNum(c.failed)} lỗi</span>` : ''}` : '<span class="muted">Chưa gửi</span>'}</div>
          ${c.last_error && c.status !== 'completed' ? `<div class="small err ellipsis" title="${esc(c.last_error)}">${esc(c.last_error)}</div>` : ''}
          <div class="muted small">Tạo ${fmtTime(c.created_at)}</div>
        </a>`;
      }).join('') || '<div class="empty">Chưa có chiến dịch nào. Bấm "+ Tạo chiến dịch" để bắt đầu.</div>';
      return cs.some((c) => c.status === 'running');
    };
    // Có chiến dịch đang chạy: làm mới mỗi 5 giây; không có: mỗi phút. Tab ẩn: không gọi máy chủ.
    let timer = null, running = await render();
    const loop = async () => {
      clearTimeout(timer);
      if (!document.hidden) { try { running = await render(); } catch { /* bỏ qua */ } }
      if (stopPolling === stop) timer = setTimeout(loop, running ? 5000 : 60000);
    };
    const stop = () => { clearTimeout(timer); onVisible = null; };
    stopPolling = stop;
    onVisible = loop;
    timer = setTimeout(loop, running ? 5000 : 60000);
  }
  $('#newCampaignBtn').onclick = async () => {
    try { const r = await api('/api/campaigns', { method: 'POST', body: { name: 'Chiến dịch ' + new Date().toLocaleDateString('vi-VN') } }); location.hash = '#campaigns/' + r.id; } catch (e) { fail(e); }
  };
  $('#backToCampaigns').onclick = () => (location.hash = '#campaigns');

  let currentCampaign = null, dirty = false, sendPage = 1, fieldKeys = [], savedForm = '';
  for (const sel of ['#cWinStart', '#cWinEnd']) $(sel).innerHTML = Array.from({ length: 25 }, (_, h) => `<option value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('');

  function checklist(el, selected, name) {
    el.innerHTML = lists.map((l) => `<label class="check"><input type="checkbox" name="${name}" value="${l.id}" ${selected.includes(l.id) ? 'checked' : ''}> ${esc(l.name)} <span class="muted small">(${fmtNum(l.count)})</span></label>`).join('')
      || '<span class="muted small">Chưa có danh sách — vào tab "Người nhận" để tạo.</span>';
  }
  const checkedIds = (name) => $$(`input[name="${name}"]:checked`).map((c) => Number(c.value));

  async function openCampaign(id) {
    // Tải dữ liệu xong mới hiện form, tránh ghi đè những gì người dùng gõ trong lúc chờ
    $('#campaignView').classList.add('hidden');
    await refreshLists();
    const c = await api('/api/campaigns/' + id);
    $('#campaignListView').classList.add('hidden');
    $('#campaignView').classList.remove('hidden');
    currentCampaign = c;
    $('#cName').value = c.name;
    $('#cSubject').value = c.subject;
    setEditorHtml(c.html);
    const parse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };
    checklist($('#cLists'), parse(c.list_ids), 'cl');
    checklist($('#cExcludeLists'), parse(c.exclude_list_ids), 'cx');
    $('#cInclude').value = c.include_rules;
    $('#cExclude').value = c.exclude_rules;
    $('#cDelayMin').value = c.delay_min;
    $('#cDelayMax').value = c.delay_max;
    $('#cWinStart').value = c.window_start;
    $('#cWinEnd').value = c.window_end;
    $('#testTo').value = store.get('testTo') || '';
    $('#countResult').textContent = '';
    $('#testResult').textContent = '';
    $('#sendFilter').value = '';
    $('#sendSearch').value = '';
    setDirty(false);
    savedForm = JSON.stringify(campaignForm());
    renderCampaignStatus(c);
    speedHint();
    loadFieldKeys();
    await loadSends(1);
    schedulePoll(nextPollDelay());
    const t2 = setInterval(tickCountdown, 1000);
    onVisible = () => pollCampaign();
    stopPolling = () => { clearTimeout(pollTimer); clearInterval(t2); onVisible = null; };
  }

  function campaignForm() {
    return {
      name: $('#cName').value,
      subject: $('#cSubject').value,
      html: getEditorHtml(),
      list_ids: checkedIds('cl'),
      exclude_list_ids: checkedIds('cx'),
      include_rules: $('#cInclude').value,
      exclude_rules: $('#cExclude').value,
      delay_min: Number($('#cDelayMin').value),
      delay_max: Number($('#cDelayMax').value),
      window_start: Number($('#cWinStart').value),
      window_end: Number($('#cWinEnd').value),
    };
  }
  function setDirty(v) {
    dirty = v;
    $('#saveState').textContent = v ? '● Chưa lưu' : '';
  }
  async function saveCampaign(quiet) {
    if (!currentCampaign) return;
    const body = campaignForm();
    if (body.delay_max < body.delay_min) { body.delay_max = body.delay_min; $('#cDelayMax').value = body.delay_min; }
    await api('/api/campaigns/' + currentCampaign.id, { method: 'PUT', body });
    savedForm = JSON.stringify(campaignForm());
    setDirty(false);
    if (!quiet) toast('Đã lưu chiến dịch');
  }
  $('#cSave').onclick = () => saveCampaign().catch(fail);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's' && currentCampaign && !$('#campaignView').classList.contains('hidden')) { e.preventDefault(); saveCampaign().catch(fail); }
  });
  window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
  $('#campaignView').addEventListener('input', (e) => {
    if (e.target.closest('.control') || e.target.closest('#sendFilter, #sendSearch, #testTo')) return;
    setDirty(true);
    if (['cDelayMin', 'cDelayMax'].includes(e.target.id)) speedHint();
  });
  $('#campaignView').addEventListener('change', (e) => {
    if (e.target.name === 'cl' || e.target.name === 'cx' || ['cWinStart', 'cWinEnd'].includes(e.target.id)) setDirty(true);
    if (e.target.name === 'cl') loadFieldKeys();
  });
  $('#cDelete').onclick = async () => {
    if (!confirm('Xóa chiến dịch này cùng toàn bộ nhật ký gửi?')) return;
    try { await api('/api/campaigns/' + currentCampaign.id, { method: 'DELETE' }); dirty = false; location.hash = '#campaigns'; toast('Đã xóa'); } catch (e) { fail(e); }
  };
  $('#cDuplicate').onclick = async () => {
    try { await saveCampaign(true); const r = await api('/api/campaigns', { method: 'POST', body: { copy_from: currentCampaign.id } }); location.hash = '#campaigns/' + r.id; toast('Đã tạo bản sao'); } catch (e) { fail(e); }
  };

  function speedHint() {
    const a = Number($('#cDelayMin').value) || 0, b = Math.max(a, Number($('#cDelayMax').value) || 0);
    const avg = (a + b) / 2 + 2;
    $('#speedHint').textContent = `≈ ${fmtNum(Math.round(3600 / avg))} email/giờ (đã tính ~2 giây mỗi lần gửi). Khuyến nghị 20–60 giây/email để hạn chế bị đánh dấu spam. Giới hạn/giờ, /ngày của tài khoản đặt ở tab Cấu hình SMTP.`;
  }

  function renderCampaignStatus(c) {
    currentCampaign = Object.assign(currentCampaign || {}, c);
    const s = c.stats || {};
    $('#cStatus').outerHTML = `<span id="cStatus">${badge(c.status)}</span>`;
    $('#cStats').innerHTML = `
      <div><span>Tổng</span><b>${fmtNum(s.total)}</b></div>
      <div><span>Đã gửi</span><b class="green-t">${fmtNum(s.sent)}</b></div>
      <div><span>Chờ gửi</span><b>${fmtNum(s.pending)}</b></div>
      <div><span>Lỗi</span><b class="red-t">${fmtNum(s.failed)}</b></div>
      <div><span>Bỏ qua</span><b class="amber-t">${fmtNum(s.skipped)}</b></div>`;
    const pct = s.total ? (100 * (s.total - s.pending)) / s.total : 0;
    $('#cProgress').style.width = pct.toFixed(1) + '%';
    const running = c.status === 'running';
    $('#cStart').disabled = running;
    $('#cStart').textContent = c.status === 'paused' ? '▶ Tiếp tục' : c.status === 'completed' ? '▶ Gửi cho người mới thêm' : '▶ Bắt đầu';
    $('#cPause').disabled = !running;
    $('#cRetry').disabled = !s.failed;
    $('#cError').textContent = c.last_error || '';
    $('#cError').className = 'small ' + (c.last_error && /^(Ngoài khung giờ|Đã đạt giới hạn)/.test(c.last_error) ? 'muted' : 'err');
    tickCountdown();
  }
  function tickCountdown() {
    const c = currentCampaign;
    if (!c) return;
    const el = $('#cNext');
    const s = c.stats || {};
    if (c.status === 'running' && c.next_send_at) {
      const sec = Math.max(0, Math.round((c.next_send_at - Date.now()) / 1000));
      const avg = ((Number(c.delay_min) || 0) + (Number(c.delay_max) || 0)) / 2 + 2;
      const remain = (s.pending || 0) * avg;
      const h = Math.floor(remain / 3600), m = Math.round((remain % 3600) / 60);
      el.textContent = (sec > 0 ? `Email tiếp theo sau ${sec >= 120 ? Math.round(sec / 60) + ' phút' : sec + ' giây'} (${fmtTime(c.next_send_at)})` : 'Đang gửi…') + (s.pending ? ` · Dự kiến xong sau ${remain < 60 ? 'dưới 1 phút' : `~${h ? h + ' giờ ' : ''}${m} phút`}` : '');
    } else if (c.status === 'completed') el.textContent = c.finished_at ? `Hoàn thành lúc ${fmtTime(c.finished_at)}` : 'Hoàn thành';
    else if (c.status === 'paused') el.textContent = 'Đã tạm dừng. Bấm "Tiếp tục" để gửi tiếp từ chỗ đã dừng.';
    else el.textContent = 'Chưa bắt đầu.';
  }
  // Hỏi máy chủ vừa đủ: ngay sau giờ gửi email kế tiếp, thay vì 4 giây/lần
  let pollTimer = null;
  function schedulePoll(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(pollCampaign, ms); }
  function nextPollDelay() {
    const c = currentCampaign;
    if (!c || c.status !== 'running') return 30000;
    if (!c.next_send_at) return 5000;
    return Math.min(30000, Math.max(2500, c.next_send_at - Date.now() + 2000));
  }
  async function pollCampaign(opts) {
    if (!currentCampaign) return;
    clearTimeout(pollTimer);
    if (document.hidden) return; // quay lại tab sẽ tự làm mới (onVisible)
    const id = currentCampaign.id;
    try {
      const c = await api(`/api/campaigns/${id}/status`);
      if (!currentCampaign || currentCampaign.id !== id) return;
      const prev = currentCampaign.stats || {};
      renderCampaignStatus({ status: c.status, stats: c.stats, next_send_at: c.next_send_at, last_error: c.last_error, finished_at: c.finished_at, delay_min: c.delay_min, delay_max: c.delay_max });
      const changed = ['sent', 'failed', 'skipped', 'pending'].some((k) => prev[k] !== c.stats[k]);
      // Đang tìm kiếm trong nhật ký thì không tự tải lại (tìm kiếm phải duyệt cả nhật ký)
      if (opts && opts.reloadLog) await loadSends(1).catch(() => {});
      else if (changed && !$('#sendSearch').value.trim()) await loadSends(sendPage).catch(() => {});
    } catch { /* bỏ qua */ }
    if (currentCampaign && currentCampaign.id === id) schedulePoll(nextPollDelay());
  }

  async function action(name, confirmMsg) {
    if (confirmMsg && !confirm(confirmMsg)) return;
    try {
      // Chỉ lưu khi nội dung có thay đổi (mỗi lần lưu là một lần ghi database)
      if (dirty || JSON.stringify(campaignForm()) !== savedForm) await saveCampaign(true);
      const r = await api(`/api/campaigns/${currentCampaign.id}/${name}`, { method: 'POST' });
      if (r.ok === false) toast(r.message, 'err');
      else toast({ start: 'Đã bắt đầu gửi', pause: 'Đã tạm dừng', restart: 'Đã bắt đầu gửi lại từ đầu', 'retry-failed': 'Đang gửi lại các email lỗi' }[name]);
      await pollCampaign({ reloadLog: true });
    } catch (e) { fail(e); }
  }
  $('#cStart').onclick = () => action('start');
  $('#cPause').onclick = () => action('pause');
  $('#cRestart').onclick = () => action('restart', 'Gửi lại từ đầu sẽ xóa toàn bộ trạng thái đã gửi và gửi lại cho TẤT CẢ người nhận (theo danh sách & bộ lọc hiện tại). Tiếp tục?');
  $('#cRetry').onclick = () => action('retry-failed');

  $('#countBtn').onclick = async () => {
    const f = campaignForm();
    try {
      const r = await api('/api/audience-count', { method: 'POST', body: f });
      $('#countResult').innerHTML = `Sẽ gửi tới <b>${fmtNum(r.count)}</b> email` + (r.before_filters !== r.count ? ` <span class="muted">(${fmtNum(r.before_filters)} trước khi lọc)</span>` : '') + ' — đã loại trùng & danh sách chặn';
    } catch (e) { fail(e); }
  };

  async function loadSends(page) {
    if (!currentCampaign) return;
    sendPage = page;
    const st = $('#sendFilter').value, q = $('#sendSearch').value.trim();
    const r = await api(`/api/campaigns/${currentCampaign.id}/sends?page=${page}&status=${st}&q=${encodeURIComponent(q)}`);
    $('#sendRows').innerHTML = r.rows.map((x) => `<tr><td>${esc(x.email)}</td><td>${esc(x.name)}</td><td>${badge(x.status)}${x.attempts > 1 ? ` <span class="muted small">×${x.attempts}</span>` : ''}</td>
      <td class="small nowrap">${fmtTime(x.sent_at)}</td><td class="small ${x.status === 'failed' ? 'err' : 'muted'} ellipsis" title="${esc(x.error)}">${esc(x.error)}</td></tr>`).join('')
      || '<tr><td colspan="5" class="empty">Chưa có dữ liệu. Bấm "Bắt đầu" để tạo hàng đợi gửi.</td></tr>';
    pager($('#sendPager'), r.total, r.page, r.size, loadSends);
  }
  $('#sendFilter').onchange = () => loadSends(1).catch(fail);
  $('#sendSearch').oninput = debounce(() => loadSends(1).catch(fail));

  // ------------------------------------------------------------------ Trình soạn thảo
  const editor = $('#editor'), source = $('#htmlSource');
  let htmlMode = false, savedRange = null;
  function setEditorHtml(html) {
    savedRange = null;
    editor.innerHTML = html || '';
    W.fixDom(editor); // ký tự Wingdings/Symbol còn sót (VD dán từ Word trước đây) -> Unicode
    source.value = editor.innerHTML;
    warnBrokenImages();
  }
  /** Ảnh người nhận không xem được (dán từ Word dạng file:///, định dạng EMF/WMF/TIFF...): báo cho người dùng */
  function warnBrokenImages() {
    const n = W.brokenImages(W.parseInert(getEditorHtml())).length;
    if (n) toast(`Nội dung có ${n} ảnh người nhận sẽ KHÔNG xem được (viền đỏ). Hãy xóa và chèn lại bằng nút "🖼 Ảnh".`, 'err');
    return n;
  }
  function getEditorHtml() {
    return htmlMode ? source.value : editor.innerHTML;
  }
  function saveRange() {
    const sel = window.getSelection();
    if (sel.rangeCount && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) savedRange = sel.getRangeAt(0).cloneRange();
  }
  function restoreRange() {
    editor.focus();
    if (!savedRange || !editor.contains(savedRange.startContainer)) {
      // Chưa đặt con trỏ: chèn vào cuối nội dung
      savedRange = document.createRange();
      savedRange.selectNodeContents(editor);
      savedRange.collapse(false);
    }
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
  ['keyup', 'mouseup', 'input'].forEach((ev) => editor.addEventListener(ev, saveRange));
  editor.addEventListener('blur', saveRange);
  try { document.execCommand('styleWithCSS', false, true); } catch { /* bỏ qua */ }

  function exec(cmd, val) {
    restoreRange();
    document.execCommand(cmd, false, val);
    saveRange();
    setDirty(true);
  }
  function insertAtCursor(text, isHtml) {
    if (htmlMode) {
      const s = source.selectionStart, e = source.selectionEnd;
      source.setRangeText(text, s, e, 'end');
      source.focus();
      setDirty(true);
    } else exec(isHtml ? 'insertHTML' : 'insertText', text);
  }
  $('#toolbar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  $('#toolbar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cmd]');
    if (!b || htmlMode) return;
    const cmd = b.dataset.cmd;
    if (cmd === 'link') {
      const url = prompt('Địa chỉ liên kết (URL):', 'https://');
      if (url) exec('createLink', url);
    } else if (cmd === 'image') {
      const url = prompt('Địa chỉ ảnh (URL công khai, VD https://.../anh.jpg):', 'https://');
      if (url) exec('insertHTML', `<img src="${esc(url)}" alt="" style="max-width:100%;height:auto">`);
    } else if (cmd === 'button') {
      const text = prompt('Chữ trên nút:', 'Xem ngay');
      if (!text) return;
      const url = prompt('Liên kết khi bấm nút:', 'https://');
      if (url) exec('insertHTML', `<p style="text-align:center"><a href="${esc(url)}" style="display:inline-block;background:#2563eb;color:#ffffff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:bold">${esc(text)}</a></p><p></p>`);
    } else exec(cmd);
  });
  $('[data-cmd="formatBlock"]').onchange = (e) => { if (!htmlMode) exec('formatBlock', '<' + e.target.value + '>'); };
  $('[data-cmd="foreColor"]').oninput = (e) => { if (!htmlMode) exec('foreColor', e.target.value); };
  $('#htmlToggle').onclick = () => {
    if (htmlMode) editor.innerHTML = source.value;
    else source.value = formatHtml(editor.innerHTML);
    htmlMode = !htmlMode;
    editor.classList.toggle('hidden', htmlMode);
    source.classList.toggle('hidden', !htmlMode);
    $('#htmlToggle').classList.toggle('active', htmlMode);
    $$('#toolbar [data-cmd]').forEach((x) => (x.disabled = htmlMode));
  };
  function formatHtml(h) {
    return h.replace(/(<\/(p|div|h[1-6]|ul|ol|li|table|tr|blockquote)>)(?!\n)/gi, '$1\n');
  }

  function renderMergeTags() {
    const base = [['name', 'Họ tên'], ['ten', 'Tên gọi (từ cuối của họ tên)'], ['email', 'Email'], ['unsubscribe_url', 'Link hủy đăng ký']];
    const extra = fieldKeys.filter((k) => !base.some((b) => b[0] === k)).map((k) => [k, 'Cột: ' + k]);
    $('#mergeTag').innerHTML = '<option value="">{{ }} Chèn biến…</option>' + [...base, ...extra].map(([k, l]) => `<option value="${esc(k)}">{{${esc(k)}}} — ${esc(l)}</option>`).join('');
  }
  async function loadFieldKeys() {
    const ids = checkedIds('cl');
    const keys = new Set();
    sampleRecipient = null;
    for (const id of ids.slice(0, 3)) {
      try {
        const r = await api(`/api/lists/${id}/recipients?size=20`);
        r.rows.forEach((x) => { try { Object.keys(JSON.parse(x.fields || '{}')).forEach((k) => keys.add(k)); } catch { /* bỏ qua */ } });
        if (!sampleRecipient && r.rows[0]) sampleRecipient = r.rows[0];
      } catch { /* bỏ qua */ }
    }
    fieldKeys = [...keys];
    renderMergeTags();
  }
  let sampleRecipient = null;
  $('#mergeTag').onchange = (e) => {
    const k = e.target.value;
    e.target.value = '';
    if (!k) return;
    if (k === 'unsubscribe_url' && !htmlMode) exec('insertHTML', '<a href="{{unsubscribe_url}}">Hủy đăng ký</a>');
    else insertAtCursor(k === 'ten' ? '{{ten|bạn}}' : `{{${k}}}`);
  };
  renderMergeTags();

  // ------------------------------------------------------------------ Ảnh trong nội dung
  // Ảnh được nhúng vào email (server chuyển thành ảnh đính kèm inline CID).
  // Chỉ PNG/JPEG/GIF hiển thị ổn định trong mọi trình đọc mail => định dạng khác (WebP, SVG, BMP...) được chuyển sang PNG/JPEG.
  // Ảnh lớn được thu nhỏ (rộng tối đa 1200px) và nén để email nhẹ, ít bị đánh dấu spam.
  const MAX_IMG_W = 1200;
  const readDataUrl = (blob) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(new Error('Không đọc được file ảnh')); fr.readAsDataURL(blob); });
  async function shrinkImage(blobOrUrl) {
    const url = typeof blobOrUrl === 'string' ? blobOrUrl : await readDataUrl(blobOrUrl);
    const mime = (/^data:([^;,]+)/.exec(url) || [])[1] || '';
    if (mime === 'image/gif') return url; // giữ ảnh động
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Trình duyệt không đọc được định dạng ảnh này. Hãy dùng PNG, JPG hoặc GIF.')); i.src = url; });
    const okType = mime === 'image/png' || mime === 'image/jpeg';
    if (okType && url.length < 250000 && img.naturalWidth <= MAX_IMG_W) return url;
    const scale = Math.min(1, MAX_IMG_W / (img.naturalWidth || MAX_IMG_W));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round((img.naturalWidth || 300) * scale));
    c.height = Math.max(1, Math.round((img.naturalHeight || 150) * scale));
    const ctx = c.getContext('2d');
    if (mime !== 'image/jpeg') {
      // Giữ nền trong suốt nếu PNG đủ nhẹ (logo, biểu tượng)
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const png = c.toDataURL('image/png');
      if (png.length < 300000) return png;
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const jpg = c.toDataURL('image/jpeg', 0.85);
    return okType && url.length <= jpg.length ? url : jpg;
  }
  function checkContentSize() {
    const mb = getEditorHtml().length / 1e6;
    if (mb > 1.9) toast(`Nội dung email đang ~${mb.toFixed(1)} MB, vượt giới hạn 1,9 MB. Hãy xóa bớt ảnh hoặc dùng ảnh từ URL.`, 'err');
    else if (mb > 1) toast(`Nội dung email đang ~${mb.toFixed(1)} MB. Email nặng dễ bị vào spam, nên dưới 1 MB.`, 'err');
  }
  async function insertImageFiles(fileList, range) {
    const files = [...(fileList || [])].filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(f.name));
    if (!files.length) return false;
    if (htmlMode) { toast('Hãy tắt chế độ HTML trước khi chèn ảnh', 'err'); return true; }
    if (range) savedRange = range;
    for (const f of files) {
      try {
        const src = await shrinkImage(f);
        exec('insertHTML', `<img src="${src}" alt="" style="max-width:100%;height:auto">`);
      } catch (err) { fail(new Error(`${f.name}: ${err.message}`)); }
    }
    checkContentSize();
    return true;
  }
  $('#imgFile').onchange = (e) => { insertImageFiles(e.target.files).catch(fail); e.target.value = ''; };
  editor.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd || htmlMode) return;
    const html = cd.getData('text/html');
    const files = [...(cd.files || [])].filter((f) => f.type.startsWith('image/'));
    const hasText = !!(html ? html.replace(/<img[^>]*>/gi, '').replace(/<[^>]+>|&nbsp;/g, '') : cd.getData('text/plain')).trim();
    // Ảnh chụp màn hình / ảnh copy: chèn ảnh. (Word/Excel cũng gửi kèm 1 ảnh chụp vùng chọn -> bỏ qua nếu có chữ.)
    if (files.length && !hasText) {
      e.preventDefault();
      insertImageFiles(files).catch(fail);
      return;
    }
    if (html && W.isWordHtml(html)) {
      e.preventDefault();
      const range = savedRange;
      W.cleanWordHtml(html, cd.getData('text/rtf'), shrinkImage)
        .then((r) => {
          savedRange = range;
          exec('insertHTML', r.html);
          if (r.missing) toast(`Đã dán nội dung từ Word nhưng ${r.missing} ảnh không lấy được. Hãy chèn các ảnh đó bằng nút "🖼 Ảnh" hoặc dùng "Tải lên Word".`, 'err');
          else if (r.recovered) toast(`Đã dán nội dung từ Word kèm ${r.recovered} ảnh`);
          checkContentSize();
        })
        .catch(fail);
      return;
    }
    // Dán thông thường: sau khi trình duyệt dán xong, đổi ký tự font ký hiệu nếu có
    setTimeout(() => { if (W.fixDom(editor)) setDirty(true); warnBrokenImages(); }, 0);
  });
  editor.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) e.preventDefault(); });
  editor.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (!files || !files.length) return;
    e.preventDefault();
    let range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(e.clientX, e.clientY);
    else if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(e.clientX, e.clientY);
      if (p) { range = document.createRange(); range.setStart(p.offsetNode, p.offset); }
    }
    insertImageFiles(files, range && editor.contains(range.startContainer) ? range : null).catch(fail);
  });

  // Tải nội dung từ file Word / TXT / HTML
  function textToHtml(t) {
    return t.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((p) => '<p>' + esc(p.trim()).replace(/\n/g, '<br>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>') + '</p>').join('\n');
  }
  // Bảng từ Word không có viền: thêm style inline để hiển thị đúng trong mọi trình đọc email
  function styleTables(html) {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    doc.querySelectorAll('table').forEach((t) => { if (!t.getAttribute('style')) t.setAttribute('style', 'border-collapse:collapse;margin:8px 0'); });
    doc.querySelectorAll('td, th').forEach((c) => { if (!c.getAttribute('style')) c.setAttribute('style', 'border:1px solid #cccccc;padding:6px 10px;vertical-align:top'); });
    doc.querySelectorAll('td > p, th > p').forEach((p) => p.setAttribute('style', 'margin:0'));
    return doc.body.firstChild.innerHTML;
  }
  $('#contentFile').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (getEditorHtml().replace(/<[^>]*>/g, '').trim() && !confirm('Thay thế nội dung hiện tại bằng nội dung trong file?')) return;
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    try {
      let html;
      if (ext === 'docx') {
        const mammoth = await P.getMammoth();
        const BAD = 'about:blank#unsupported-image';
        let badImages = 0;
        const res = await mammoth.convertToHtml({ arrayBuffer: await f.arrayBuffer() }, {
          // Chữ dùng font Wingdings/Symbol (✓ ➢ ▪ ...) -> ký tự Unicode thật
          transformDocument: mammoth.transforms.run((run) => {
            const font = W.fontOf(run.font);
            if (!font) return run;
            return Object.assign({}, run, { children: run.children.map((c) => (c.type === 'text' ? Object.assign({}, c, { value: W.mapText(font, c.value) }) : c)) });
          }),
          // Ảnh EMF/WMF/TIFF (trình duyệt và mail không hiển thị được) -> bỏ qua và báo
          convertImage: mammoth.images.imgElement((image) => image.read('base64').then(async (b64) => {
            try { return { src: await shrinkImage(`data:${image.contentType};base64,${b64}`) }; } catch { badImages++; return { src: BAD }; }
          })),
        });
        const holder = W.parseInert(res.value);
        holder.querySelectorAll(`img[src="${BAD}"]`).forEach((x) => x.remove());
        html = styleTables(holder.innerHTML);
        if (badImages) setTimeout(() => toast(`${badImages} ảnh trong file Word có định dạng không hỗ trợ (EMF/WMF/TIFF…) nên đã bị bỏ qua. Hãy lưu ảnh đó thành PNG/JPG rồi chèn bằng nút "🖼 Ảnh".`, 'err'), 3200);
      } else if (ext === 'doc') {
        throw new Error('File .doc (Word 97-2003) không được hỗ trợ. Hãy mở bằng Word, chọn Lưu thành .docx rồi tải lại.');
      } else {
        let text = await P.readText(f);
        if (ext === 'html' || ext === 'htm') {
          const doc = new DOMParser().parseFromString(text, 'text/html');
          doc.querySelectorAll('script, iframe, object, embed').forEach((x) => x.remove());
          W.fixDom(doc.body);
          html = doc.body.innerHTML;
          if (!$('#cSubject').value && doc.title) $('#cSubject').value = doc.title;
        } else {
          const m = /^\s*(?:subject|tiêu đề|tieu de)\s*:\s*(.+)\n/i.exec(text);
          if (m) { if (!$('#cSubject').value) $('#cSubject').value = m[1].trim(); text = text.slice(m[0].length); }
          html = textToHtml(text);
        }
      }
      if (htmlMode) $('#htmlToggle').click();
      setEditorHtml(html);
      setDirty(true);
      toast(`Đã tải nội dung từ ${f.name}`);
    } catch (err) { fail(err); }
  };

  // Xem trước & gửi thử
  function previewVars() {
    const r = sampleRecipient || { email: 'khachhang@example.com', name: 'Nguyễn Văn A', fields: '{}' };
    let f = {};
    try { f = JSON.parse(r.fields || '{}'); } catch { /* bỏ qua */ }
    const words = String(r.name || '').trim().split(/\s+/).filter(Boolean);
    const v = {};
    for (const [k, val] of Object.entries(f)) v[P.normKey(k)] = String(val);
    Object.assign(v, { email: r.email, name: r.name, ho_ten: r.name, ten: words[words.length - 1] || '', first_name: words[words.length - 1] || '', ho: words.length > 1 ? words[0] : '', unsubscribe_url: '#' });
    return v;
  }
  function render(tpl, vars, html) {
    return tpl.replace(/\{\{\s*([^{}|]+?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g, (_m, k, d) => {
      let v = vars[P.normKey(k.replace(/<[^>]*>/g, ''))];
      if (v == null || v === '') v = (d || '').replace(/<[^>]*>/g, '');
      return html ? esc(v) : v;
    });
  }
  $('#previewBtn').onclick = () => {
    const v = previewVars();
    $('#previewSubject').innerHTML = `<b>Tiêu đề:</b> ${esc(render($('#cSubject').value, v, false))} &nbsp;·&nbsp; <b>Gửi tới:</b> ${esc(v.name)} &lt;${esc(v.email)}&gt;`;
    $('#previewFrame').srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0}img{max-width:100%;height:auto}</style></head><body><div style="max-width:680px;margin:0 auto;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222">${render(getEditorHtml(), v, true)}</div></body></html>`;
    $('#previewDialog').showModal();
  };
  $('#testSendBtn').onclick = async () => {
    const to = $('#testTo').value.trim();
    if (!to) return toast('Nhập email nhận thử', 'err');
    store.set('testTo', to);
    const out = $('#testResult');
    out.className = 'small mt muted';
    out.textContent = 'Đang gửi thử…';
    try {
      await saveCampaign(true);
      const r = await api('/api/test-email', { method: 'POST', body: { to, campaign_id: currentCampaign.id } });
      out.className = 'small mt ' + (r.ok ? 'green-t' : 'err');
      out.textContent = r.ok ? `✓ Đã gửi thử tới ${to}. Máy chủ trả lời: ${r.response}` : '✗ ' + r.error;
      if (r.ok && r.warning) { out.className = 'small mt err'; out.textContent += ` — ⚠ Lưu ý: ${r.warning}.`; }
    } catch (e) { out.className = 'small mt err'; out.textContent = '✗ ' + e.message; }
  };

  boot();
})();
