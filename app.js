// ===== 기본 설정 =====
const GRADES = [
  { v: 1, l: '1학년' }, { v: 2, l: '2학년' }, { v: 3, l: '3학년' },
  { v: 4, l: '4학년' }, { v: 5, l: '5학년' },
  { v: -2, l: '교사' }, { v: -1, l: '해당없음' }
];
const SYNC_MS = 45000;
const AUTO_CLOSE_HOUR = 14; // 오후 2시 이후, 카드 안 찍은 친구는 자동으로 '결석' 처리
const SCAN_IDLE_MS = 120;
const WELCOME_MS = 2500;

function gradeLabel(v) {
  const g = GRADES.find(x => x.v === v);
  return g ? g.l : '해당없음';
}
function todayStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function nowTimeStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

// ===== 로컬 저장 =====
const store = {
  get cfg() { return JSON.parse(localStorage.getItem('cfg') || 'null') || { url: '', token: '' }; },
  set cfg(v) { localStorage.setItem('cfg', JSON.stringify(v)); },
  get roster() { return JSON.parse(localStorage.getItem('roster') || '[]'); },
  set roster(v) { localStorage.setItem('roster', JSON.stringify(v)); },
  get todayAtt() { return JSON.parse(localStorage.getItem('att_' + todayStr()) || '{}'); },
  set todayAtt(v) { localStorage.setItem('att_' + todayStr(), JSON.stringify(v)); },
  get fontScale() { return localStorage.getItem('fontScale') || '1'; },
  set fontScale(v) { localStorage.setItem('fontScale', v); }
};

// ===== 서버 통신 =====
async function apiPost(body) {
  const cfg = store.cfg;
  if (!cfg.url) throw new Error('구글시트 연결이 안 되어 있어요');
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  });
  return res.json();
}
async function apiGet(params) {
  const cfg = store.cfg;
  if (!cfg.url) throw new Error('구글시트 연결이 안 되어 있어요');
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(cfg.url + '?' + qs);
  return res.json();
}

async function pullRoster() {
  const cfg = store.cfg;
  if (!cfg.url) return;
  const r = await apiGet({ action: 'roster', token: cfg.token });
  if (!r.ok) return;
  const local = store.roster;
  const byCard = {};
  local.forEach(k => byCard[k.card] = k);
  (r.items || []).forEach(it => {
    const existing = byCard[it.card];
    if (!existing || (it.updatedAt || 0) >= (existing.updatedAt || 0)) {
      byCard[it.card] = { card: it.card, name: it.name, grade: it.grade, guardian: it.guardian || '', deleted: !!it.deleted, updatedAt: it.updatedAt || 0 };
    }
  });
  store.roster = Object.values(byCard);
  renderRosterList();
  setSyncStatus('시트 동기화 완료');
}

async function pushRosterItem(item) {
  const cfg = store.cfg;
  await apiPost({ action: 'roster', token: cfg.token, rows: [{ card: item.card, name: item.name, grade: gradeLabel(item.grade), guardian: item.guardian || '', updatedAt: item.updatedAt, deleted: !!item.deleted }] });
}

async function pullAttendanceToday() {
  const cfg = store.cfg;
  if (!cfg.url) return;
  const r = await apiGet({ action: 'attendance', token: cfg.token, date: todayStr() });
  if (!r.ok) return;
  const att = store.todayAtt;
  (r.rows || []).forEach(row => { att[row.card] = { status: row.status, time: row.time, note: row.note || '' }; });
  store.todayAtt = att;
  refreshCounts();
}

async function pushAttendance(card, name, grade, status, note, force) {
  const cfg = store.cfg;
  const row = { date: todayStr(), time: status === '출석' ? nowTimeStr() : '', grade: gradeLabel(grade), name: name, status: status, note: note || '', card: card, force: !!force };
  // 네트워크 전송 성공 여부와 상관없이, 화면 카운트·목록은 바로 반영한다
  const att = store.todayAtt;
  att[card] = { status: status, time: row.time, note: row.note, name: name, grade: grade };
  store.todayAtt = att;
  refreshCounts();
  if (cfg.url) await apiPost({ token: cfg.token, rows: [row] });
}

// 오늘 로컬에 기록된 출결을 전부 다시 시트로 보낸다 (전송 실패했던 것들 복구용)
// 오늘 출결을 전부(이미 기록된 것 + 아직 카드 안 찍은 친구는 결석으로 간주) 시트로 보낸다
async function sendTodayAttendance() {
  const cfg = store.cfg;
  if (!cfg.url) throw new Error('구글시트 연결이 안 되어 있어요');
  const att = store.todayAtt;
  const roster = store.roster.filter(k => !k.deleted && k.grade !== -2);
  const rosterByCard = {};
  roster.forEach(k => { rosterByCard[k.card] = k; });

  // 아직 카드 안 찍은 친구는 '결석'으로 채워 넣는다 (비고: 태그 안함)
  roster.forEach(k => {
    if (!att[k.card]) {
      att[k.card] = { status: '결석', time: '', note: '태그 안함', name: k.name, grade: k.grade };
    }
  });
  store.todayAtt = att;
  refreshCounts();

  const rows = Object.keys(att).map(card => {
    const a = att[card];
    const kid = rosterByCard[card];
    const name = a.name || (kid ? kid.name : '') || card;
    const grade = (a.grade !== undefined && a.grade !== null) ? a.grade : (kid ? kid.grade : -1);
    return {
      date: todayStr(), time: a.time || '',
      grade: gradeLabel(grade), name: name,
      status: a.status, note: a.note || '', card: card, force: true
    };
  });
  if (!rows.length) return { ok: true, added: 0, updated: 0, empty: true };
  const r = await apiPost({ token: cfg.token, rows: rows });
  if (!r || r.ok === false) throw new Error((r && r.error) || '알 수 없는 오류');
  return r;
}

function setSyncStatus(text) { document.getElementById('syncStatus').textContent = text; }

// ===== 모달/화면 전환 =====
function openModal(id) { document.getElementById(id).classList.add('active'); }
function closeModal(id) { document.getElementById(id).classList.remove('active'); }
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  focusScan();
}
function focusScan() {
  // 모달이 열려 있거나, 사용자가 실제 입력칸(텍스트/셀렉트 등)을 쓰고 있으면
  // 스캔용 히든 입력창으로 포커스를 뺏어오지 않는다.
  if (document.querySelector('.modal.active')) return;
  const el = document.activeElement;
  if (el && el.id !== 'scanInput' && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
  try { document.getElementById('scanInput').focus({ preventScroll: true }); } catch (e) {}
}

// ===== 카드 스캔 캡처 =====
let scanBuf = '';
let scanTimer = null;
function initScanCapture() {
  const input = document.getElementById('scanInput');
  document.addEventListener('click', focusScan);
  setInterval(focusScan, 1000);
  focusScan();

  input.addEventListener('input', () => {
    scanBuf = input.value.trim();
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => finalizeScan(), SCAN_IDLE_MS);
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); if (scanTimer) clearTimeout(scanTimer); finalizeScan(); }
  });
}
function finalizeScan() {
  const card = scanBuf.trim();
  scanBuf = '';
  document.getElementById('scanInput').value = '';
  if (!card) return;
  handleCardScan(card);
}

function handleCardScan(card) {
  const kid = store.roster.find(k => k.card === card && !k.deleted);
  if (!kid) { showWelcome('err', '등록되지 않은 카드예요', card); return; }
  const att = store.todayAtt;
  if (att[card] && att[card].status === '출석') {
    showWelcome('dup', kid.name + ' (' + gradeLabel(kid.grade) + ')', '이미 출석 처리됐어요');
    return;
  }
  showWelcome('ok', kid.name + ' (' + gradeLabel(kid.grade) + ')', '환영합니다!');
  playDing();
  pushAttendance(card, kid.name, kid.grade, '출석', '').catch(() => {});
}

function showWelcome(kind, name, sub) {
  const area = document.getElementById('welcomeArea');
  const title = document.querySelector('.centerArea .title');
  const guide = document.getElementById('guideText');
  area.className = 'centerArea ' + kind;
  if (kind === 'err') {
    title.innerHTML = '앗, 모르는 카드예요';
    guide.textContent = sub;
  } else {
    title.innerHTML = name + '!<br>환영해요!';
    guide.textContent = sub;
  }
  clearTimeout(showWelcome._t);
  showWelcome._t = setTimeout(() => {
    area.className = 'centerArea';
    title.innerHTML = '아동부 친구들!<br>환영해요!';
    guide.textContent = '카드를 찍어주세요';
  }, WELCOME_MS);
}

function playDing() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 880;
    o.connect(g); g.connect(ctx.destination);
    g.gain.setValueAtTime(0.15, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    o.start(); o.stop(ctx.currentTime + 0.5);
  } catch (e) {}
}

// ===== 카운트 =====
function refreshCounts() {
  const att = store.todayAtt;
  const roster = store.roster.filter(k => !k.deleted && k.grade !== -2);
  // 아직 출석 체크 안 된 친구는 전부 '결석'으로 잡는다 (출석한 친구 수의 나머지)
  let present = 0;
  roster.forEach(k => {
    const a = att[k.card];
    if (a && a.status === '출석') present++;
  });
  const absent = roster.length - present;
  document.getElementById('presentCount').textContent = present;
  document.getElementById('absentCount').textContent = absent;
}

// ===== 학년별 필터 칩 =====
const GRADE_FILTER_OPTS_ALL = [{ v: 'all', l: '전체' }, { v: 1, l: '1학년' }, { v: 2, l: '2학년' },
  { v: 3, l: '3학년' }, { v: 4, l: '4학년' }, { v: 5, l: '5학년' }, { v: -2, l: '교사' }];
const GRADE_FILTER_OPTS_KIDS = GRADE_FILTER_OPTS_ALL.filter(o => o.v !== -2);

function buildGradeFilterRow(elId, options, current, onSelect) {
  const row = document.getElementById(elId);
  if (!row) return;
  row.innerHTML = '';
  options.forEach(opt => {
    const el = document.createElement('div');
    el.className = 'chip' + (opt.v === current ? ' sel' : '');
    el.textContent = opt.l;
    el.addEventListener('click', () => onSelect(opt.v));
    row.appendChild(el);
  });
}
function sortByGradeThenName(a, b) {
  const ka = a.grade < 0 ? (a.grade === -2 ? 100 : 99) : a.grade;
  const kb = b.grade < 0 ? (b.grade === -2 ? 100 : 99) : b.grade;
  if (ka !== kb) return ka - kb;
  return a.name.localeCompare(b.name, 'ko');
}

// ===== 출석/결석 친구들 목록 =====
let listKind = 'present';
let listGradeFilter = 'all';
function openNameList(kind) {
  listKind = kind;
  listGradeFilter = 'all';
  document.getElementById('listTitle').textContent = kind === 'present' ? '출석한 친구들' : '결석한 친구들';
  renderNameList();
  showScreen('screenList');
}
function renderNameList() {
  buildGradeFilterRow('listGradeFilter', GRADE_FILTER_OPTS_KIDS, listGradeFilter, v => { listGradeFilter = v; renderNameList(); });
  const att = store.todayAtt;
  let roster = store.roster.filter(k => !k.deleted && k.grade !== -2);
  if (listGradeFilter !== 'all') roster = roster.filter(k => k.grade === listGradeFilter);
  const names = roster.filter(k => {
    const a = att[k.card];
    return listKind === 'present' ? (a && a.status === '출석') : !(a && a.status === '출석');
  }).sort(sortByGradeThenName);
  const box = document.getElementById('nameList');
  box.innerHTML = '';
  if (!names.length) {
    box.innerHTML = '<div class="emptyHint">아직 없어요</div>';
    return;
  }
  // 학년별로 묶어서 "1학년  이름 이름 이름" 식으로 한 줄씩 보여준다
  const grouped = {};
  names.forEach(k => {
    const g = gradeLabel(k.grade);
    (grouped[g] = grouped[g] || []).push(k.name);
  });
  GRADE_FILTER_OPTS_KIDS.filter(o => o.v !== 'all').forEach(o => {
    const g = o.l;
    if (!grouped[g] || !grouped[g].length) return;
    const row = document.createElement('div');
    row.className = 'gradeGroup';
    row.innerHTML = '<div class="gradeGroupLabel">' + g + ' <span class="gradeGroupCount">(' + grouped[g].length + '명)</span></div>' +
      '<div class="gradeGroupNames">' + grouped[g].join(' &nbsp; ') + '</div>';
    box.appendChild(row);
  });
}

// ===== 명단 관리 =====
let rosterGradeFilter = 'all';
function renderRosterList() {
  buildGradeFilterRow('rosterGradeFilter', GRADE_FILTER_OPTS_ALL, rosterGradeFilter, v => { rosterGradeFilter = v; renderRosterList(); });
  const list = document.getElementById('rosterList');
  let roster = store.roster.filter(k => !k.deleted);
  if (rosterGradeFilter !== 'all') roster = roster.filter(k => k.grade === rosterGradeFilter);
  roster.sort(sortByGradeThenName);
  list.innerHTML = '';
  if (!roster.length) { list.innerHTML = '<div class="emptyHint">등록된 친구가 없어요</div>'; return; }
  // 학년별로 묶고, 이름(보호자) 칩을 눌러서 수정하는 촘촘한 레이아웃
  const grouped = {};
  roster.forEach(k => {
    const g = gradeLabel(k.grade);
    (grouped[g] = grouped[g] || []).push(k);
  });
  GRADE_FILTER_OPTS_ALL.filter(o => o.v !== 'all').forEach(o => {
    const g = o.l;
    if (!grouped[g] || !grouped[g].length) return;
    const group = document.createElement('div');
    group.className = 'gradeGroup';
    const label = document.createElement('div');
    label.className = 'gradeGroupLabel';
    label.innerHTML = g + ' <span class="gradeGroupCount">(' + grouped[g].length + '명)</span>';
    group.appendChild(label);
    const wrap = document.createElement('div');
    wrap.className = 'kidChipWrap';
    grouped[g].forEach(k => {
      const chip = document.createElement('span');
      chip.className = 'kidChip';
      chip.textContent = k.name + (k.guardian ? ' (' + k.guardian + ')' : '');
      chip.addEventListener('click', () => openKidModal(k));
      wrap.appendChild(chip);
    });
    group.appendChild(wrap);
    list.appendChild(group);
  });
}

// ===== 출석·결석 수동 처리 =====
let manualGradeFilter = 'all';
function renderManualList() {
  buildGradeFilterRow('manualGradeFilter', GRADE_FILTER_OPTS_ALL, manualGradeFilter, v => { manualGradeFilter = v; renderManualList(); });
  const list = document.getElementById('manualList');
  const att = store.todayAtt;
  let roster = store.roster.filter(k => !k.deleted);
  if (manualGradeFilter !== 'all') roster = roster.filter(k => k.grade === manualGradeFilter);
  roster.sort(sortByGradeThenName);
  list.innerHTML = '';
  if (!roster.length) { list.innerHTML = '<div class="emptyHint">등록된 친구가 없어요</div>'; return; }
  roster.forEach(k => {
    const cur = att[k.card] && att[k.card].status;
    const row = document.createElement('div');
    row.className = 'rosterRow manual';
    row.innerHTML =
      '<span class="grade">' + gradeLabel(k.grade) + '</span><span class="name">' + k.name + '</span>' +
      '<div class="statusBtns">' +
        '<button class="statusBtn present' + (cur === '출석' ? ' active' : '') + '" data-card="' + k.card + '">출석</button>' +
        '<button class="statusBtn absent' + (cur !== '출석' ? ' active' : '') + '" data-card="' + k.card + '">결석</button>' +
      '</div>';
    list.appendChild(row);
  });
}
function onManualClick(e) {
  const btn = e.target.closest('.statusBtn');
  if (!btn) return;
  const card = btn.dataset.card;
  const kid = store.roster.find(k => k.card === card);
  if (!kid) return;
  const status = btn.classList.contains('present') ? '출석' : '결석';
  pushAttendance(card, kid.name, kid.grade, status, '수동 처리', true).catch(() => {});
  renderManualList();
}

// ===== 카드 등록/수정 모달 =====
let editingCard = null;
let selectedGrade = 1;
function buildGradeRow() {
  const row = document.getElementById('gradeRow');
  row.innerHTML = '';
  GRADES.forEach(g => {
    const el = document.createElement('div');
    el.className = 'g' + (g.v === selectedGrade ? ' sel' : '');
    el.textContent = g.l;
    el.addEventListener('click', () => { selectedGrade = g.v; buildGradeRow(); });
    row.appendChild(el);
  });
}
function openKidModal(kid) {
  editingCard = kid ? kid.card : null;
  document.getElementById('kidModalTitle').textContent = kid ? '📇 카드 수정' : '📇 카드 등록';
  document.getElementById('kidCard').value = kid ? kid.card : '';
  document.getElementById('kidCard').disabled = !!kid;
  document.getElementById('kidName').value = kid ? kid.name : '';
  document.getElementById('kidGuardian').value = kid ? (kid.guardian || '') : '';
  selectedGrade = kid ? kid.grade : 1;
  buildGradeRow();
  document.getElementById('kidDelete').style.display = kid ? 'inline-block' : 'none';
  openModal('modalKid');
}
function closeKidModal() { closeModal('modalKid'); editingCard = null; }

async function saveKid() {
  const card = document.getElementById('kidCard').value.trim();
  const name = document.getElementById('kidName').value.trim();
  const guardian = document.getElementById('kidGuardian').value.trim();
  if (!card || !name) { alert('카드번호와 이름을 입력해 주세요'); return; }
  const roster = store.roster;
  const idx = roster.findIndex(k => k.card === card);
  const item = { card, name, grade: selectedGrade, guardian, deleted: false, updatedAt: Date.now() };
  if (idx >= 0) roster[idx] = item; else roster.push(item);
  store.roster = roster;
  renderRosterList();
  closeKidModal();
  await pushRosterItem(item).catch(() => alert('저장은 됐지만 시트 전송에 실패했어요. 나중에 다시 동기화해 주세요.'));
}
async function deleteKid() {
  if (!editingCard) return;
  if (!confirm('정말 삭제할까요?')) return;
  const roster = store.roster;
  const idx = roster.findIndex(k => k.card === editingCard);
  if (idx >= 0) {
    roster[idx].deleted = true;
    roster[idx].updatedAt = Date.now();
    store.roster = roster;
    await pushRosterItem(roster[idx]).catch(() => {});
  }
  renderRosterList();
  closeKidModal();
}

// ===== 방문자 등록 =====
let selectedVisitorGrade = -1;
function buildVisitorGradeRow() {
  const row = document.getElementById('vGradeRow');
  row.innerHTML = '';
  GRADES.filter(g => g.v !== -2).forEach(g => {
    const el = document.createElement('div');
    el.className = 'g' + (g.v === selectedVisitorGrade ? ' sel' : '');
    el.textContent = g.l;
    el.addEventListener('click', () => { selectedVisitorGrade = g.v; buildVisitorGradeRow(); });
    row.appendChild(el);
  });
}
function openVisitorModal() {
  document.getElementById('vName').value = '';
  selectedVisitorGrade = -1;
  buildVisitorGradeRow();
  document.getElementById('vPhone').value = '';
  document.getElementById('vInviter').value = '';
  const isSelfEntry = new URLSearchParams(location.search).get('visitor') === '1';
  document.getElementById('visitorQrBlock').style.display = isSelfEntry ? 'none' : '';
  if (!isSelfEntry) {
    document.getElementById('visitorQrImg').src =
      'https://api.qrserver.com/v1/create-qr-code/?size=260x260&data=' + encodeURIComponent(visitorFormUrl());
  }
  openModal('modalVisitor');
}
async function saveVisitor() {
  const name = document.getElementById('vName').value.trim();
  if (!name) { alert('이름을 입력해 주세요'); return; }
  const grade = selectedVisitorGrade;
  const phone = document.getElementById('vPhone').value.trim();
  const inviter = document.getElementById('vInviter').value.trim();
  const card = '방문-' + Date.now();
  const noteParts = ['방문자'];
  if (phone) noteParts.push(phone);
  if (inviter) noteParts.push('전도:' + inviter);
  closeModal('modalVisitor');
  showWelcome('ok', name + ' (방문)', '환영합니다!');
  playDing();
  await pushAttendance(card, name, grade, '출석', noteParts.join(' / ')).catch(() => {});
}

function visitorFormUrl() {
  const u = new URL(location.href);
  u.search = '?visitor=1';
  u.hash = '';
  return u.toString();
}

// ===== 화면 유지(Wake Lock) =====
let wakeLock = null;
async function requestWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') requestWakeLock(); });

// ===== 글자 크기 =====
function applyFontScale() {
  document.documentElement.style.setProperty('--font-scale', store.fontScale === '0' ? '0.85' : (store.fontScale === '2' ? '1.25' : '1'));
  document.getElementById('fontSizeRange').value = store.fontScale;
}

// ===== 오후 2시 자동 결석 마감 =====
async function maybeAutoClose() {
  const now = new Date();
  if (now.getHours() < AUTO_CLOSE_HOUR) return;
  const key = 'autoClosed_' + todayStr();
  if (localStorage.getItem(key)) return;
  if (store.cfg.url) await sendTodayAttendance().catch(() => {});
  localStorage.setItem(key, '1');
}

async function syncAll() {
  setSyncStatus('동기화 중...');
  try { await Promise.all([pullRoster(), pullAttendanceToday()]); setSyncStatus('시트 동기화 완료'); }
  catch (e) { setSyncStatus('동기화 실패'); }
}

function init() {
  initScanCapture();
  requestWakeLock();
  applyFontScale();
  refreshCounts();
  renderRosterList();

  const cfg = store.cfg;
  document.getElementById('cfgUrl').value = cfg.url;
  document.getElementById('cfgToken').value = cfg.token;
  if (!cfg.url) setSyncStatus('구글시트 연결 필요');

  // 메인 화면
  document.getElementById('btnSettings').addEventListener('click', () => openModal('modalSettings'));
  document.getElementById('btnTopRefresh').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.style.opacity = '0.5';
    await syncAll().catch(() => {});
    btn.disabled = false; btn.style.opacity = '';
  });
  document.getElementById('btnPresentList').addEventListener('click', () => openNameList('present'));
  document.getElementById('btnAbsentList').addEventListener('click', () => openNameList('absent'));
  document.getElementById('btnAddKidMain').addEventListener('click', () => openKidModal(null));
  document.getElementById('btnVisitorMain').addEventListener('click', openVisitorModal);

  // 설정 메뉴
  document.getElementById('btnSettingsClose').addEventListener('click', () => closeModal('modalSettings'));
  document.getElementById('miRoster').addEventListener('click', () => { closeModal('modalSettings'); renderRosterList(); showScreen('screenRoster'); });
  document.getElementById('miManual').addEventListener('click', () => { closeModal('modalSettings'); renderManualList(); showScreen('screenManual'); });
  document.getElementById('btnManualClose').addEventListener('click', () => showScreen('screenMain'));
  document.getElementById('manualList').addEventListener('click', onManualClick);
  document.getElementById('miConnect').addEventListener('click', () => { closeModal('modalSettings'); openModal('modalConnect'); });
  document.getElementById('miFont').addEventListener('click', () => { closeModal('modalSettings'); openModal('modalFont'); });
  document.getElementById('miPushToday').addEventListener('click', async () => {
    closeModal('modalSettings');
    setSyncStatus('오늘 출결 보내는 중...');
    try {
      const r = await sendTodayAttendance();
      setSyncStatus('시트 동기화 완료');
      if (r.empty) alert('오늘 명단에 보낼 친구가 없어요.');
      else alert('오늘 출결 ' + Object.keys(store.todayAtt).length + '명을 전송했어요 (카드 안 찍은 친구는 결석으로 처리). 새로 추가 ' + (r.added || 0) + ', 수정 ' + (r.updated || 0));
    } catch (e) {
      setSyncStatus('전송 실패');
      alert('전송 실패: ' + e.message);
    }
  });

  document.getElementById('btnConnectClose').addEventListener('click', () => closeModal('modalConnect'));
  document.getElementById('btnSaveCfg').addEventListener('click', async () => {
    const url = document.getElementById('cfgUrl').value.trim();
    const token = document.getElementById('cfgToken').value.trim();
    store.cfg = { url, token };
    const status = document.getElementById('cfgStatus');
    status.textContent = '연결 확인 중...';
    try { await syncAll(); status.textContent = '연결 완료! 명단 ' + store.roster.length + '명 받아왔어요.'; }
    catch (e) { status.textContent = '연결 실패: ' + e.message; }
  });

  document.getElementById('btnFontClose').addEventListener('click', () => closeModal('modalFont'));
  document.getElementById('fontSizeRange').addEventListener('input', e => { store.fontScale = e.target.value; applyFontScale(); });

  // 명단 관리 화면
  document.getElementById('btnRosterClose').addEventListener('click', () => showScreen('screenMain'));
  document.getElementById('btnAddKid').addEventListener('click', () => openKidModal(null));
  document.getElementById('kidCancel').addEventListener('click', closeKidModal);
  document.getElementById('kidSave').addEventListener('click', saveKid);
  document.getElementById('kidDelete').addEventListener('click', deleteKid);

  // 출석/결석 목록 화면
  document.getElementById('btnListClose').addEventListener('click', () => showScreen('screenMain'));

  // 방문자 등록
  document.getElementById('btnVisitorClose').addEventListener('click', () => closeModal('modalVisitor'));
  document.getElementById('btnVisitorSave').addEventListener('click', saveVisitor);

  showScreen('screenMain');
  if (store.cfg.url) syncAll().catch(() => {});
  maybeAutoClose().catch(() => {});
  setInterval(() => { if (store.cfg.url) syncAll().catch(() => {}); }, SYNC_MS);
  setInterval(() => { maybeAutoClose().catch(() => {}); }, 60000);

  // QR로 들어온 방문자 본인 입력 화면
  if (new URLSearchParams(location.search).get('visitor') === '1') {
    openVisitorModal();
  }
}

document.addEventListener('DOMContentLoaded', init);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
