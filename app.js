'use strict';
// Gmail Hub（ブラウザ版）— すべてのGmailをひとつの画面で
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const COLORS = ['#ff5b2e', '#2f6fde', '#2f9d62', '#9a4fd6', '#d99a1e', '#d6417a'];
const FOLDERS = { INBOX: '受信トレイ', UNREAD: '未読', STARRED: 'スター付き', SENT: '送信済み' };
const PAGE = 25;
const $ = (s) => document.querySelector(s);
const wide = () => matchMedia('(min-width: 900px)').matches;

const S = {
  accounts: JSON.parse(localStorage.getItem('gh.accounts') || '[]'), // {email,color,token,exp}
  folder: 'INBOX', account: 'all', q: '', items: [], max: PAGE, current: null, unread: {}, cache: new Map(),
};
const saveAcc = () => localStorage.setItem('gh.accounts', JSON.stringify(S.accounts));
const live = (a) => a.token && a.exp > Date.now() + 30000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Googleログイン（ブラウザのポップアップ） ----------
function waitGis() {
  return new Promise((res, rej) => {
    let n = 0;
    (function t() { if (window.google?.accounts?.oauth2) return res(); if (++n > 100) return rej(new Error('Googleのログイン部品を読み込めませんでした')); setTimeout(t, 100); })();
  });
}
async function getToken(hint, prompt) {
  await waitGis();
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: window.GH_CLIENT_ID, scope: SCOPE,
      callback: (r) => r.error ? reject(new Error(r.error_description || r.error)) : resolve(r),
      error_callback: (e) => reject(new Error(e.type === 'popup_closed' ? 'ログインが中断されました' : (e.message || e.type))),
    });
    client.requestAccessToken({ prompt, hint, login_hint: hint });
  });
}
async function addAccount() {
  try {
    const t = await getToken(undefined, 'select_account consent');
    const prof = await fetch(API + '/profile', { headers: { Authorization: 'Bearer ' + t.access_token } }).then(r => r.json());
    if (!prof.emailAddress) throw new Error('メールアドレスを取得できませんでした');
    const old = S.accounts.find(a => a.email === prof.emailAddress);
    const acc = { email: prof.emailAddress, color: old?.color || COLORS[S.accounts.length % COLORS.length], token: t.access_token, exp: Date.now() + t.expires_in * 1000 };
    S.accounts = S.accounts.filter(a => a.email !== acc.email).concat(acc);
    saveAcc(); closeSheet($('#welcome')); renderAccounts(); refreshAll();
    toast(acc.email + ' を追加しました');
  } catch (e) { toast(e.message); }
}
async function reconnect(acc) {
  try {
    const t = await getToken(acc.email, '');
    Object.assign(acc, { token: t.access_token, exp: Date.now() + t.expires_in * 1000 });
    saveAcc(); renderAccounts(); refreshAll();
  } catch (e) { toast(e.message); }
}

// ---------- Gmail API ----------
async function gmail(acc, path, opts = {}) {
  if (!live(acc)) { const e = new Error(acc.email + '：再接続が必要です'); e.expired = true; throw e; }
  const r = await fetch(API + path, { ...opts, headers: { Authorization: 'Bearer ' + acc.token, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (r.status === 401) { acc.exp = 0; saveAcc(); renderBanner(); const e = new Error(acc.email + '：再接続が必要です'); e.expired = true; throw e; }
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error?.message || ('エラー ' + r.status)); }
  return r.status === 204 ? {} : r.json();
}
const findAcc = (email) => S.accounts.find(a => a.email === email);
const header = (m, n) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === n.toLowerCase())?.value || '';

async function listFor(acc) {
  const p = new URLSearchParams({ maxResults: String(S.max) });
  if (S.folder === 'UNREAD') { p.append('labelIds', 'INBOX'); p.append('labelIds', 'UNREAD'); }
  else p.append('labelIds', S.folder);
  if (S.q) p.set('q', S.q);
  const l = await gmail(acc, '/messages?' + p);
  const metas = await Promise.all((l.messages || []).map(m =>
    gmail(acc, `/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject`)));
  return metas.map(m => ({
    account: acc.email, color: acc.color, id: m.id, threadId: m.threadId,
    from: header(m, S.folder === 'SENT' ? 'To' : 'From'), subject: header(m, 'Subject'), snippet: decodeEntities(m.snippet || ''),
    date: Number(m.internalDate), unread: (m.labelIds || []).includes('UNREAD'), starred: (m.labelIds || []).includes('STARRED'),
  }));
}
function decodeEntities(s) { const t = document.createElement('textarea'); t.innerHTML = s; return t.value; }
function b64dec(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
function b64enc(str) { const bytes = new TextEncoder().encode(str); let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b)); return btoa(bin); }
function extractBody(payload) {
  let html = '', text = ''; const atts = [];
  (function walk(p) {
    if (!p) return;
    if (p.filename) atts.push({ name: p.filename, size: p.body?.size || 0 });
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = b64dec(p.body.data);
    else if (p.mimeType === 'text/plain' && p.body?.data && !text) text = b64dec(p.body.data);
    (p.parts || []).forEach(walk);
  })(payload);
  return { html, text, atts };
}
async function fetchMail(m) {
  const key = m.account + m.id;
  if (!S.cache.has(key)) {
    const p = gmail(findAcc(m.account), `/messages/${m.id}?format=full`).then(x => ({
      ...m, to: header(x, 'To'), cc: header(x, 'Cc'), fromFull: header(x, 'From'), replyTo: header(x, 'Reply-To'),
      messageId: header(x, 'Message-ID'), ...extractBody(x.payload),
    }));
    p.catch(() => S.cache.delete(key));
    S.cache.set(key, p);
    if (S.cache.size > 60) S.cache.delete(S.cache.keys().next().value);
  }
  return S.cache.get(key);
}
const modify = (m, add = [], remove = []) => gmail(findAcc(m.account), `/messages/${m.id}/modify`, { method: 'POST', body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) });
const trash = (m) => gmail(findAcc(m.account), `/messages/${m.id}/trash`, { method: 'POST' });
const untrash = (m) => gmail(findAcc(m.account), `/messages/${m.id}/untrash`, { method: 'POST' });
const encodeHeader = (s) => /^[\x00-\x7f]*$/.test(s) ? s : `=?UTF-8?B?${b64enc(s)}?=`;
async function sendMail({ account, to, cc, subject, body, threadId, inReplyTo }) {
  const lines = [`From: ${account}`, `To: ${to}`, ...(cc ? [`Cc: ${cc}`] : []), `Subject: ${encodeHeader(subject || '')}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64',
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []), '', b64enc(body || '').replace(/(.{76})/g, '$1\r\n')];
  const raw = b64enc(lines.join('\r\n')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await gmail(findAcc(account), '/messages/send', { method: 'POST', body: JSON.stringify(threadId ? { raw, threadId } : { raw }) });
}

// ---------- 表示 ----------
function fmtTime(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨日';
  return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
const nameOf = (s) => (s.replace(/<.*>/, '').replace(/"/g, '').trim() || s.replace(/[<>]/g, '')).trim();
const addrOf = (s) => (s.match(/<([^>]+)>/) || [, s])[1].trim();

function countTo(el, n) {
  const from = Number(el.textContent) || 0; if (from === n) return;
  const t0 = performance.now();
  (function f(t) { const k = Math.min(1, (t - t0) / 320); el.textContent = Math.round(from + (n - from) * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(f); })(t0);
}
function renderStats() {
  const vals = Object.entries(S.unread).filter(([e]) => S.account === 'all' || e === S.account).map(([, v]) => v || 0);
  countTo($('#sUnread'), vals.reduce((a, b) => a + b, 0));
  const start = new Date(); start.setHours(0, 0, 0, 0);
  countTo($('#sToday'), S.items.filter(i => i.date >= start.getTime()).length);
  const total = Object.values(S.unread).reduce((a, b) => a + (b || 0), 0);
  document.title = total ? `Gmail Hub (${total})` : 'Gmail Hub';
  if (navigator.setAppBadge) total ? navigator.setAppBadge(total).catch(() => {}) : navigator.clearAppBadge().catch(() => {});
}
function renderAccounts() {
  const chips = [`<button class="chip ${S.account === 'all' ? 'active' : ''}" data-acc="all">すべて</button>`]
    .concat(S.accounts.map(a => `<button class="chip ${S.account === a.email ? 'active' : ''}" data-acc="${esc(a.email)}"><span class="dot" style="background:${a.color}"></span>${esc(a.email.split('@')[0])}${S.unread[a.email] ? `<span class="cnt">${S.unread[a.email]}</span>` : ''}</button>`));
  $('#accList').innerHTML = S.accounts.length > 1 ? chips.join('') : '';
  $('#accManage').innerHTML = S.accounts.map(a => `<div class="accrow"><span class="avatar" style="background:${a.color}">${esc(a.email[0].toUpperCase())}</span>
    <div class="who"><div class="em">${esc(a.email)}</div><div class="st ${live(a) ? '' : 'ng'}">${live(a) ? '接続中' : '再接続が必要'}</div></div>
    ${live(a) ? '' : `<button class="pill-btn small dark" data-reconnect="${esc(a.email)}">再接続</button>`}
    <button class="icon-btn" data-remove="${esc(a.email)}" aria-label="外す"><svg><use href="#i-trash"/></svg></button></div>`).join('');
  $('#cFrom').innerHTML = S.accounts.map(a => `<option>${esc(a.email)}</option>`).join('');
  renderBanner();
}
function renderBanner() {
  const dead = S.accounts.filter(a => !live(a));
  $('#reconnect').classList.toggle('hidden', !dead.length);
  if (dead.length) $('#reconnect span').textContent = dead.length === 1 ? `${dead[0].email.split('@')[0]} の再接続が必要です` : `${dead.length}件のアカウントの再接続が必要です`;
}
function skeleton() { $('#list').innerHTML = '<div class="skel"></div>'.repeat(6); }
function renderList() {
  const L = $('#list');
  if (!S.items.length) { L.innerHTML = ''; $('#moreBtn').classList.add('hidden'); if (!$('#errors').textContent) $('#errors').innerHTML = '<div class="empty">メールはありません</div>'; return; }
  const multi = S.accounts.length > 1 && S.account === 'all';
  L.innerHTML = S.items.map((m, i) => `<div class="row" role="listitem"><div class="acts l"><span>アーカイブ</span></div><div class="acts r"><span>削除</span></div>
    <button class="item ${m.unread ? 'unread' : ''} ${S.current && S.current.id === m.id ? 'sel' : ''}" data-i="${i}" style="animation-delay:${Math.min(i, 12) * 12}ms">
      <span class="bar" style="background:${multi ? m.color : (m.unread ? 'var(--accent)' : 'transparent')}"></span>
      <span class="from">${esc(nameOf(m.from) || '(差出人なし)')}${multi ? `<span class="acc">${esc(m.account.split('@')[0])}</span>` : ''}</span>
      <span class="time">${fmtTime(m.date)}</span>
      <span class="subj">${esc(m.subject || '(件名なし)')}</span>
      <span class="snip">${esc(m.snippet)}</span></button></div>`).join('');
  $('#moreBtn').classList.toggle('hidden', S.items.length < S.max);
}

async function load(fresh = true) {
  if (!S.accounts.length) { $('#list').innerHTML = ''; return; }
  if (fresh) { S.max = PAGE; skeleton(); }
  $('#refreshBtn').classList.add('spin');
  const targets = S.account === 'all' ? S.accounts : [findAcc(S.account)].filter(Boolean);
  const errs = [];
  const lists = await Promise.all(targets.map(a => listFor(a).catch(e => { errs.push(e); return []; })));
  S.items = lists.flat().sort((a, b) => b.date - a.date);
  $('#errors').innerHTML = errs.filter(e => !e.expired).map(e => `<div>${esc(e.message)}</div>`).join('');
  renderBanner(); renderList(); renderStats();
  $('#refreshBtn').classList.remove('spin');
}
async function refreshUnread() {
  await Promise.all(S.accounts.map(async a => {
    try { S.unread[a.email] = (await gmail(a, '/labels/INBOX')).messagesUnread || 0; } catch { S.unread[a.email] = S.unread[a.email] || 0; }
  }));
  renderStats(); renderAccounts();
}
const refreshAll = () => { refreshUnread(); load(true); };

// ---------- 本文（iPhone風に横から出す） ----------
function showDetail(on) {
  const d = $('#detail');
  if (on) { d.classList.add('in'); d.setAttribute('aria-hidden', 'false'); $('#home').classList.add('pushed'); document.body.classList.add('detail-open'); }
  else { d.classList.remove('in'); d.setAttribute('aria-hidden', wide() ? 'false' : 'true'); $('#home').classList.remove('pushed'); document.body.classList.remove('detail-open'); }
}
function emptyDetail() {
  S.current = null;
  $('#dBody').innerHTML = '<div class="placeholder" style="height:60vh">メールを選ぶとここに表示されます</div>';
  document.querySelectorAll('.item.sel').forEach(x => x.classList.remove('sel'));
}
function drawHead(m) {
  return `<div class="dsubj">${esc(m.subject || '(件名なし)')}</div>
  <div class="dmeta"><span class="avatar" style="background:${m.color}">${esc((nameOf(m.from) || '?')[0].toUpperCase())}</span>
  <div class="who"><div class="name">${esc(nameOf(m.from))}</div><div class="sub">${esc(addrOf(m.fromFull || m.from))} → ${esc(m.account)}</div></div>
  <div class="sub" style="font-size:12px;color:var(--sub)">${new Date(m.date).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</div></div>`;
}
async function openMail(m) {
  S.current = { ...m };
  document.querySelectorAll('.item.sel').forEach(x => x.classList.remove('sel'));
  document.querySelector(`.item[data-i="${S.items.indexOf(m)}"]`)?.classList.add('sel');
  $('#backLabel').textContent = FOLDERS[S.folder];
  $('[data-r="star"]').classList.toggle('on', m.starred);
  $('#dBody').innerHTML = drawHead(m) + '<p style="color:var(--faint)">' + esc(m.snippet) + '</p>';
  if (!wide()) { showDetail(true); history.pushState({ detail: 1 }, ''); }
  if (m.unread) {
    m.unread = false; S.unread[m.account] = Math.max(0, (S.unread[m.account] || 1) - 1);
    document.querySelector(`.item[data-i="${S.items.indexOf(m)}"]`)?.classList.remove('unread');
    renderStats(); modify(m, [], ['UNREAD']).catch(() => {});
  }
  try {
    const full = await fetchMail(m);
    if (!S.current || S.current.id !== m.id) return;
    S.current = { ...full, starred: m.starred };
    const body = $('#dBody');
    body.innerHTML = drawHead(full);
    if (full.html) {
      const f = document.createElement('iframe');
      f.className = 'frame'; f.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox allow-same-origin');
      f.srcdoc = `<!doctype html><meta charset="utf-8"><base target="_blank"><style>body{margin:16px;font:15px/1.6 -apple-system,"Segoe UI","Hiragino Sans","Yu Gothic UI",sans-serif;color:#111316;word-break:break-word}img{max-width:100%;height:auto}table{max-width:100%}</style>${full.html}`;
      f.onload = () => { try { f.style.height = (f.contentDocument.documentElement.scrollHeight + 4) + 'px'; } catch { f.style.height = '70vh'; } };
      body.appendChild(f);
    } else {
      const pre = document.createElement('pre'); pre.className = 'plain'; pre.textContent = full.text || full.snippet; body.appendChild(pre);
    }
    if (full.atts.length) body.insertAdjacentHTML('beforeend', `<div class="atts">${full.atts.map(a => `<span class="att">📎 ${esc(a.name)}</span>`).join('')}</div>`);
  } catch (e) { if (S.current?.id === m.id) $('#dBody').insertAdjacentHTML('beforeend', `<p class="err">${esc(e.message)}</p>`); }
}
function closeDetail() { if (!wide() && $('#detail').classList.contains('in')) history.back(); }
window.addEventListener('popstate', () => { if ($('#detail').classList.contains('in')) showDetail(false); });

// ---------- 操作（元に戻す付き） ----------
let toastTimer, undoFn;
function toast(text, undo) {
  $('#toastText').textContent = text; undoFn = undo;
  $('#toastUndo').classList.toggle('hidden', !undo);
  $('#toast').classList.add('show'); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('show'), undo ? 5000 : 3000);
}
$('#toastUndo').onclick = async () => { $('#toast').classList.remove('show'); if (undoFn) { await undoFn(); load(false); } };

function dropItem(m) {
  const i = S.items.findIndex(x => x.id === m.id && x.account === m.account);
  const el = document.querySelector(`.item[data-i="${i}"]`);
  if (el) el.classList.add('gone');
  setTimeout(() => { S.items = S.items.filter(x => x !== S.items[i]); renderList(); renderStats(); }, 220);
  if (S.current && S.current.id === m.id) { if (wide()) emptyDetail(); else closeDetail(); }
}
async function act(kind, m) {
  try {
    if (kind === 'archive') { dropItem(m); await modify(m, [], ['INBOX']); toast('アーカイブしました', () => modify(m, ['INBOX'], [])); }
    if (kind === 'trash') { dropItem(m); await trash(m); toast('ゴミ箱に移しました', () => untrash(m)); }
    if (kind === 'star') {
      m.starred = !m.starred; const it = S.items.find(x => x.id === m.id); if (it) it.starred = m.starred;
      $('[data-r="star"]').classList.toggle('on', m.starred);
      await modify(m, m.starred ? ['STARRED'] : [], m.starred ? [] : ['STARRED']); toast(m.starred ? 'スターを付けました' : 'スターを外しました');
    }
    if (kind === 'unread') {
      await modify(m, ['UNREAD'], []); const it = S.items.find(x => x.id === m.id); if (it) it.unread = true;
      S.unread[m.account] = (S.unread[m.account] || 0) + 1; renderList(); renderStats();
      if (wide()) emptyDetail(); else closeDetail(); toast('未読にしました');
    }
    refreshUnread();
  } catch (e) { toast(e.message); load(false); }
}

// ---------- 作成・返信・転送 ----------
let draft = {};
function compose(kind = 'new', m = null) {
  if (!S.accounts.length) return addAccount();
  draft = {}; $('#cErr').textContent = '';
  const from = m ? m.account : (S.account !== 'all' ? S.account : S.accounts[0].email);
  $('#cFrom').value = from; $('#cTo').value = ''; $('#cCc').value = ''; $('#cSubject').value = ''; $('#cBody').value = '';
  $('#composeTitle').textContent = { new: '新規メール', reply: '返信', forward: '転送' }[kind];
  if (m && kind === 'reply') {
    $('#cTo').value = addrOf(m.replyTo || m.fromFull || m.from);
    $('#cSubject').value = /^re:/i.test(m.subject) ? m.subject : 'Re: ' + m.subject;
    $('#cBody').value = `\n\n${new Date(m.date).toLocaleString('ja-JP')} ${nameOf(m.from)}:\n` + (m.text || m.snippet || '').split('\n').map(l => '> ' + l).join('\n');
    draft = { threadId: m.threadId, inReplyTo: m.messageId };
  }
  if (m && kind === 'forward') {
    $('#cSubject').value = /^fwd?:/i.test(m.subject) ? m.subject : 'Fwd: ' + m.subject;
    $('#cBody').value = `\n\n---------- 転送メッセージ ----------\nFrom: ${m.fromFull || m.from}\n件名: ${m.subject}\n\n${m.text || m.snippet || ''}`;
  }
  openSheet($('#compose'));
  setTimeout(() => (kind === 'reply' ? $('#cBody') : $('#cTo')).focus(), 320);
  if (kind === 'reply') setTimeout(() => $('#cBody').setSelectionRange(0, 0), 330);
}
$('#cSend').onclick = async () => {
  const to = $('#cTo').value.trim();
  if (!to) { $('#cErr').textContent = '宛先を入れてください'; return; }
  $('#cSend').disabled = true; $('#cSend').textContent = '送信中…';
  try {
    await sendMail({ account: $('#cFrom').value, to, cc: $('#cCc').value.trim(), subject: $('#cSubject').value, body: $('#cBody').value, ...draft });
    closeSheet($('#compose')); toast('送信しました');
    if (S.folder === 'SENT') load(false);
  } catch (e) { $('#cErr').textContent = e.message; }
  $('#cSend').disabled = false; $('#cSend').textContent = '送信';
};
$('#cCancel').onclick = () => closeSheet($('#compose'));

// ---------- シート ----------
function openSheet(el) { el.classList.remove('hidden', 'closing'); }
function closeSheet(el) { if (el.classList.contains('hidden')) return; el.classList.add('closing'); setTimeout(() => el.classList.add('hidden'), 190); }
document.querySelectorAll('.overlay').forEach(o => o.addEventListener('click', (e) => { if (e.target === o && o.id !== 'welcome') closeSheet(o); }));

// ---------- イベント ----------
$('#list').addEventListener('click', (e) => {
  const it = e.target.closest('.item'); if (!it || it.dataset.swiped) return;
  openMail(S.items[Number(it.dataset.i)]);
});
// 一覧のスワイプ：右でアーカイブ、左で削除
let sw = null;
$('#list').addEventListener('touchstart', (e) => {
  const it = e.target.closest('.item'); if (!it) return;
  sw = { it, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, lock: null }; delete it.dataset.swiped;
}, { passive: true });
$('#list').addEventListener('touchmove', (e) => {
  if (!sw) return;
  const dx = e.touches[0].clientX - sw.x, dy = e.touches[0].clientY - sw.y;
  if (sw.lock === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) sw.lock = Math.abs(dx) > Math.abs(dy);
  if (!sw.lock) return;
  sw.dx = dx; sw.it.style.transition = 'none'; sw.it.style.transform = `translateX(${dx}px)`;
  const row = sw.it.parentElement; row.querySelector('.acts.l').style.opacity = dx > 0 ? 1 : 0; row.querySelector('.acts.r').style.opacity = dx < 0 ? 1 : 0;
}, { passive: true });
$('#list').addEventListener('touchend', () => {
  if (!sw) return; const { it, dx } = sw; sw = null;
  it.style.transition = ''; it.style.transform = '';
  if (Math.abs(dx) > 8) { it.dataset.swiped = 1; setTimeout(() => delete it.dataset.swiped, 50); }
  if (Math.abs(dx) > 90) act(dx > 0 ? 'archive' : 'trash', S.items[Number(it.dataset.i)]);
});
$('#accList').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  S.account = c.dataset.acc; renderAccounts(); load(true);
});
document.querySelectorAll('.tab[data-folder]').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  S.folder = t.dataset.folder; $('#folderTitle').textContent = FOLDERS[S.folder];
  if (wide()) emptyDetail(); else closeDetail();
  $('#home').scrollTo({ top: 0, behavior: 'smooth' }); load(true);
});
$('#accTab').onclick = () => { renderAccounts(); openSheet($('#accounts')); };
$('#aClose').onclick = () => closeSheet($('#accounts'));
$('#addAccBtn').onclick = addAccount;
$('#welcomeAdd').onclick = addAccount;
$('#accManage').addEventListener('click', (e) => {
  const r = e.target.closest('[data-reconnect]'); if (r) return reconnect(findAcc(r.dataset.reconnect));
  const d = e.target.closest('[data-remove]');
  if (d && confirm(d.dataset.remove + ' をこのアプリから外しますか？（Gmail自体には影響しません）')) {
    const a = findAcc(d.dataset.remove);
    if (a?.token) try { google.accounts.oauth2.revoke(a.token, () => {}); } catch {}
    S.accounts = S.accounts.filter(x => x.email !== d.dataset.remove); delete S.unread[d.dataset.remove];
    if (S.account === d.dataset.remove) S.account = 'all';
    saveAcc(); renderAccounts(); load(true);
    if (!S.accounts.length) { closeSheet($('#accounts')); openSheet($('#welcome')); }
  }
});
$('#reconnectBtn').onclick = () => { const a = S.accounts.find(x => !live(x)); if (a) reconnect(a); };
$('#refreshBtn').onclick = refreshAll;
$('#fab').onclick = () => compose('new');
$('#backBtn').onclick = closeDetail;
$('#moreBtn').onclick = () => { S.max += PAGE; load(false); };
document.querySelectorAll('[data-r]').forEach(b => b.onclick = () => {
  const m = S.current; if (!m) return;
  const k = b.dataset.r;
  if (k === 'reply' || k === 'forward') return compose(k, m);
  act(k, m);
});
document.querySelectorAll('.stat').forEach(s => s.onclick = () => {
  if (s.dataset.stat === 'unread') document.querySelector('.tab[data-folder="UNREAD"]').click();
});
$('#searchBtn').onclick = () => { $('#searchBar').classList.remove('hidden'); $('#search').focus(); };
$('#searchCancel').onclick = () => { $('#searchBar').classList.add('hidden'); if (S.q) { S.q = ''; $('#search').value = ''; load(true); } };
$('#search').addEventListener('keydown', (e) => { if (e.key === 'Enter') { S.q = $('#search').value.trim(); load(true); $('#search').blur(); } });

// パソコン用のキー操作
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select')) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('#compose').classList.contains('hidden')) $('#cSend').click(); return; }
  if (e.key === 'Escape') { document.querySelectorAll('.overlay:not(.hidden):not(#welcome)').forEach(closeSheet); return; }
  const i = S.current ? S.items.findIndex(x => x.id === S.current.id) : -1;
  if (e.key === 'j' || e.key === 'ArrowDown') { const n = S.items[i + 1]; if (n) { e.preventDefault(); openMail(n); document.querySelector(`.item[data-i="${i + 1}"]`)?.scrollIntoView({ block: 'nearest' }); } }
  if (e.key === 'k' || e.key === 'ArrowUp') { const n = S.items[i - 1]; if (n) { e.preventDefault(); openMail(n); document.querySelector(`.item[data-i="${i - 1}"]`)?.scrollIntoView({ block: 'nearest' }); } }
  if (e.key === 'c') { e.preventDefault(); compose('new'); }
  if (e.key === '/') { e.preventDefault(); $('#searchBtn').click(); }
  if (!S.current) return;
  if (e.key === 'r') { e.preventDefault(); compose('reply', S.current); }
  if (e.key === 'f') { e.preventDefault(); compose('forward', S.current); }
  if (e.key === 'e') act('archive', S.current);
  if (e.key === '#' || e.key === 'Delete') act('trash', S.current);
  if (e.key === 's') act('star', S.current);
  if (e.key === 'u') act('unread', S.current);
});

// ---------- はじまり ----------
function boot() {
  $('#today').textContent = new Date().toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
  if (wide()) { $('#detail').setAttribute('aria-hidden', 'false'); emptyDetail(); }
  renderAccounts();
  if (!S.accounts.length) { openSheet($('#welcome')); return; }
  refreshAll();
}
matchMedia('(min-width: 900px)').addEventListener('change', () => { if (wide()) { showDetail(false); $('#detail').setAttribute('aria-hidden', 'false'); if (!S.current) emptyDetail(); } });
setInterval(() => { if (document.visibilityState === 'visible' && S.accounts.some(live)) refreshUnread(); renderBanner(); }, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.accounts.length) refreshAll(); });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
boot();
