// ===== 기본 설정 =====
const GRADES = [
  { v: 0, l: '미취학' }, { v: 1, l: '1학년' }, { v: 2, l: '2학년' }, { v: 3, l: '3학년' },
  { v: 4, l: '4학년' }, { v: 5, l: '5학년' }, { v: 6, l: '6학년' },
  { v: -2, l: '교사' }, { v: -1, l: '해당없음' }
];
const SYNC_MS = 45000;            // 명단/출석 동기화 주기 (30~60초 사이)
const SCAN_IDLE_MS = 120;         // 리더기 입력 종료로 보는 대기시간
const WELCOME_MS = 2500;          // 환영 화면 유지 시간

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

async function pushAttendance(card, name, grade, status, note) {
  const cfg = store.cfg;
  const row = { date: todayStr(), time: status === '출석' ? nowTimeStr() : '', grade: gradeLabel(grade), name: name, status: status, note: note || '', card: card };
  await apiPost({ token: cfg.token, rows: [row] });
  const att = store.todayAtt;
  att[card] = { status: status, time: row.time, note: row.note };
  store.todayAtt = att;
  refreshCounts();
}

// ===== 화면 전환 =====
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  document.getElementById('scanInput').focus();
}

// ===== 카드 스캔 캡처 (HID 키보드 방식 리더기: 포커스만 있으면 어디서든 문자가 들어옴) =====
let scanBuf = '';
let scanTimer = null;
function initScanCapture() {
  const input = document.getElementById('scanInput');
  const keepFocus = () => { try { input.focus({ preventScroll: true }); } catch (e) {} };
  document.addEventListener('click', keepFocus);
  setInterval(keepFocus, 1000);
  keepFocus();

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

function showWelcome(kind, big, sub) {
  const area = document.getElementById('welcomeArea');
  area.className = 'welcomeArea ' + kind;
  area.innerHTML = '<div class="big">' + big + '</div><div class="sub">' + sub + '</div>';
  clearTimeout(showWelcome._t);
  showWelcome._t = setTimeout(() => {
    area.className = 'welcomeArea';
    area.innerHTML = '<div class="guide">카드를 찍어주세요</div>';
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
  let present = 0, absent = 0;
  roster.forEach(k => {
    const a = att[k.card];
    if (a && a.status === '출석') present++;
    else if (a && a.status === '결석') absent++;
  });
  document.getElementById('presentCount').textContent = '출석 ' + present;
  document.getElementById('absentCount').textContent = '결석 ' + absent;
  document.getElementById('dateLabel').textContent = todayStr();
}

// ===== 오늘 마감 (스캔 안 한 아이 전부 결석 처리) =====
async function closeToday() {
  if (!confirm('오늘 아직 카드를 안 찍은 아이들을 모두 결석 처리할까요?')) return;
  const roster = store.roster.filter(k => !k.deleted);
  const att = store.todayAtt;
  const rows = [];
  roster.forEach(k => {
    if (!att[k.card]) {
      rows.push({ date: todayStr(), time: '', grade: gradeLabel(k.grade), name: k.name, status: '결석', note: '', card: k.card });
      att[k.card] = { status: '결석', time: '', note: '' };
    }
  });
  store.todayAtt = att;
  refreshCounts();
  if (rows.length) {
    const cfg = store.cfg;
    await apiPost({ token: cfg.token, rows: rows }).catch(() => {});
  }
  alert('마감 완료: ' + rows.length + '명 결석 처리');
}

// ===== 명단 관리 화면 =====
function renderRosterList() {
  const list = document.getElementById('rosterList');
  const roster = store.roster.filter(k => !k.deleted).sort((a, b) => {
    const ka = a.grade < 0 ? (a.grade === -2 ? 100 : 99) : a.grade;
    const kb = b.grade < 0 ? (b.grade === -2 ? 100 : 99) : b.grade;
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name, 'ko');
  });
  list.innerHTML = '';
  roster.forEach(k => {
    const row = document.createElement('div');
    row.className = 'rosterRow';
    row.innerHTML = '<span class="grade">' + gradeLabel(k.grade) + '</span><span class="name">' + k.name + '</span>' +
      (k.guardian ? '<span class="guardian">보호자: ' + k.guardian + '</span>' : '');
    row.addEventListener('click', () => openKidModal(k));
    list.appendChild(row);
  });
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
  document.getElementById('kidModalTitle').textContent = kid ? '카드 수정' : '카드 등록';
  document.getElementById('kidCard').value = kid ? kid.card : '';
  document.getElementById('kidCard').disabled = !!kid;
  document.getElementById('kidName').value = kid ? kid.name : '';
  document.getElementById('kidGuardian').value = kid ? (kid.guardian || '') : '';
  selectedGrade = kid ? kid.grade : 1;
  buildGradeRow();
  document.getElementById('kidDelete').style.display = kid ? 'block' : 'none';
  document.getElementById('modalKid').classList.add('active');
}
function closeKidModal() { document.getElementById('modalKid').classList.remove('active'); editingCard = null; }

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
async function registerVisitor() {
  const name = prompt('방문한 친구 이름을 입력해 주세요');
  if (!name) return;
  const card = '방문-' + Date.now();
  const grade = prompt('학년을 입력해 주세요 (예: 3학년, 미취학)', '미취학') || '해당없음';
  await pushAttendance(card, name, -1, '출석', '방문자').catch(() => {});
  // 방문자는 화면에만 즉시 반영 (명단에는 넣지 않음, 기존 앱과 동일)
  const att = store.todayAtt; att[card] = { status: '출석', time: nowTimeStr(), note: '방문자' };
  store.todayAtt = att;
  showWelcome('ok', name + ' (방문)', '환영합니다!');
  playDing();
}

// ===== 화면 유지(Wake Lock) =====
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') requestWakeLock();
});

// ===== 초기화 =====
function applyFontScale() {
  document.documentElement.style.setProperty('--font-scale', store.fontScale === '0' ? '0.85' : (store.fontScale === '2' ? '1.25' : '1'));
  document.getElementById('fontSizeRange').value = store.fontScale;
}

async function syncAll() {
  await Promise.all([pullRoster(), pullAttendanceToday()]);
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

  document.getElementById('btnSettings').addEventListener('click', () => showScreen('screenSettings'));
  document.getElementById('btnSettingsClose').addEventListener('click', () => showScreen('screenMain'));
  document.getElementById('btnRoster').addEventListener('click', () => { renderRosterList(); showScreen('screenRoster'); });
  document.getElementById('btnRosterClose').addEventListener('click', () => showScreen('screenMain'));
  document.getElementById('btnVisitor').addEventListener('click', registerVisitor);
  document.getElementById('btnClose').addEventListener('click', closeToday);
  document.getElementById('btnAddKid').addEventListener('click', () => openKidModal(null));
  document.getElementById('kidCancel').addEventListener('click', closeKidModal);
  document.getElementById('kidSave').addEventListener('click', saveKid);
  document.getElementById('kidDelete').addEventListener('click', deleteKid);

  document.getElementById('btnSaveCfg').addEventListener('click', async () => {
    const url = document.getElementById('cfgUrl').value.trim();
    const token = document.getElementById('cfgToken').value.trim();
    store.cfg = { url, token };
    const status = document.getElementById('cfgStatus');
    status.textContent = '연결 확인 중...';
    try {
      await syncAll();
      status.textContent = '연결 완료! 명단 ' + store.roster.length + '명 받아왔어요.';
    } catch (e) {
      status.textContent = '연결 실패: ' + e.message;
    }
  });
  document.getElementById('btnResyncAll').addEventListener('click', () => syncAll());
  document.getElementById('fontSizeRange').addEventListener('input', e => {
    store.fontScale = e.target.value; applyFontScale();
  });

  showScreen('screenMain');
  if (store.cfg.url) syncAll().catch(() => {});
  setInterval(() => { if (store.cfg.url) syncAll().catch(() => {}); }, SYNC_MS);
}

document.addEventListener('DOMContentLoaded', init);
