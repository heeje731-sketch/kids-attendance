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
  (r.rows || []).forEach(row => {
    // 이미 이 기기에 이름이 있으면 그대로 두고, 없을 때만(다른 기기에서 찍은 경우) 시트 값으로 채운다.
    const name = row.name || (att[row.card] && att[row.card].name) || '';
    att[row.card] = { status: row.status, time: row.time, note: row.note || '', name: name, synced: true };
  });
  store.todayAtt = att;
  refreshCounts();
}

async function pushAttendance(card, name, grade, status, note, force) {
  const cfg = store.cfg;
  const row = { date: todayStr(), time: status === '출석' ? nowTimeStr() : '', grade: gradeLabel(grade), name: name, status: status, note: note || '', card: card, force: !!force };
  // 네트워크(와이파이)가 끊겨 있어도, 화면 카운트·목록·중복 체크는 휴대폰에 바로 저장해서 즉시 반영한다.
  // 시트 전송은 synced:false로 표시해 두고, 나중에 네트워크가 돌아오면 자동으로 재전송한다.
  const att = store.todayAtt;
  att[card] = { status: status, time: row.time, note: row.note, name: name, grade: grade, synced: false };
  store.todayAtt = att;
  refreshCounts();
  if (!cfg.url) return;
  await apiPost({ token: cfg.token, rows: [row] });
  const att2 = store.todayAtt;
  if (att2[card]) { att2[card].synced = true; store.todayAtt = att2; }
}

// 와이파이가 끊겨서 시트에 못 보낸 출결을, 연결이 돌아오면 자동으로 다시 보낸다.
let retryingAttendance = false;
async function retryPendingAttendance() {
  const cfg = store.cfg;
  if (!cfg.url || retryingAttendance) return;
  const att = store.todayAtt;
  const pending = Object.keys(att).filter(card => att[card] && att[card].synced === false);
  if (!pending.length) return;
  retryingAttendance = true;
  try {
    const rows = pending.map(card => {
      const a = att[card];
      return { date: todayStr(), time: a.time || '', grade: gradeLabel(a.grade), name: a.name, status: a.status, note: a.note || '', card: card, force: true };
    });
    await apiPost({ token: cfg.token, rows: rows });
    const att2 = store.todayAtt;
    pending.forEach(card => { if (att2[card]) att2[card].synced = true; });
    store.todayAtt = att2;
    setSyncStatus('밀렸던 출결 ' + pending.length + '건 전송 완료');
  } catch (e) {
    // 아직도 연결이 안 되면 그대로 두고 다음 기회에 다시 시도
  } finally {
    retryingAttendance = false;
  }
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
  const att3 = store.todayAtt;
  Object.keys(att3).forEach(card => { att3[card].synced = true; });
  store.todayAtt = att3;
  return r;
}

function setSyncStatus(text) { document.getElementById('syncStatus').textContent = text; }

// ===== 모달/화면 전환 =====
// 모달/화면을 열 때마다 히스토리를 하나 쌓아서, 네비게이션 바 뒤로가기나
// 스와이프 뒤로가기 제스처로도 닫히게(= X 버튼과 동일하게) 만든다.
function pushNav() { history.pushState({ kidsAppNav: true }, ''); }
function openModal(id) { document.getElementById(id).classList.add('active'); pushNav(); }
function closeModal(id) { document.getElementById(id).classList.remove('active'); }
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  focusScan();
  if (id !== 'screenMain') pushNav();
}
// 뒤로가기/스와이프(popstate)가 발생하면: 열린 모달이 있으면 그것부터 닫고,
// 없으면 현재 화면을 메인으로. X 버튼 등은 history.back()을 호출해서 여기로 합류시킨다.
window.addEventListener('popstate', () => {
  const openModalEl = document.querySelector('.modal.active');
  if (openModalEl) {
    closeModal(openModalEl.id);
    if (openModalEl.id === 'modalKid') editingCard = null;
    if (openModalEl.id === 'modalCardWait') {
      awaitingRegisterScan = false;
      if (registerScanTimer) { clearTimeout(registerScanTimer); registerScanTimer = null; }
    }
    return;
  }
  const activeScreen = document.querySelector('.screen.active');
  if (activeScreen && activeScreen.id !== 'screenMain') {
    showScreen('screenMain');
  }
});
function focusScan() {
  // 모달이 열려 있거나, 사용자가 실제 입력칸(텍스트/셀렉트 등)을 쓰고 있으면
  // 스캔용 히든 입력창으로 포커스를 뺏어오지 않는다.
  // 단, '카드를 찍어주세요' 대기 모달은 예외 — 그 상태에서도 카드 스캔을 받아야 한다.
  const activeModal = document.querySelector('.modal.active');
  if (activeModal && activeModal.id !== 'modalCardWait') return;
  const el = document.activeElement;
  if (el && el.id !== 'scanInput' && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
  try { document.getElementById('scanInput').focus({ preventScroll: true }); } catch (e) {}
}

// ===== 카드 스캔 캡처 =====
let scanBuf = '';
let scanTimer = null;
function initScanCapture() {
  const input = document.getElementById('scanInput');
  document.addEventListener('click', () => { focusScan(); unlockAudio(); });
  setInterval(focusScan, 1000);
  focusScan();

  input.addEventListener('input', () => {
    scanBuf = input.value.trim();
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => finalizeScan(), SCAN_IDLE_MS);
  });
  input.addEventListener('keydown', e => {
    // NFC 리더기가 보내는 실제 키 입력이므로, 이걸 '사용자 동작'으로 인정받아 오디오 잠금을 풀어둔다.
    // (탭 한 번 없이 카드만 찍는 실사용 환경에서는 click 이벤트가 아예 없기 때문)
    unlockAudio();
    if (e.key === 'Enter') { e.preventDefault(); if (scanTimer) clearTimeout(scanTimer); finalizeScan(); }
  });
}
function finalizeScan() {
  const card = scanBuf.trim();
  scanBuf = '';
  document.getElementById('scanInput').value = '';
  if (!card) return;
  if (awaitingRegisterScan) { completeCardRegistration(card); return; }
  handleCardScan(card);
}

// ===== 카드 등록: 버튼 누르면 먼저 카드를 찍게 하고, 찍히면 이름 입력창으로 넘어간다 =====
let awaitingRegisterScan = false;
let registerScanTimer = null;
const REGISTER_SCAN_TIMEOUT_MS = 10000;
function startCardRegistration() {
  awaitingRegisterScan = true;
  openModal('modalCardWait');
  if (registerScanTimer) clearTimeout(registerScanTimer);
  registerScanTimer = setTimeout(() => {
    if (!awaitingRegisterScan) return;
    awaitingRegisterScan = false;
    history.back(); // 10초 안에 안 찍으면 자동으로 닫고 원래 화면으로
  }, REGISTER_SCAN_TIMEOUT_MS);
}
function cancelCardRegistration() {
  awaitingRegisterScan = false;
  if (registerScanTimer) { clearTimeout(registerScanTimer); registerScanTimer = null; }
  history.back();
}
function completeCardRegistration(card) {
  awaitingRegisterScan = false;
  if (registerScanTimer) { clearTimeout(registerScanTimer); registerScanTimer = null; }
  closeModal('modalCardWait'); // 화면만 닫고, 히스토리 깊이는 아래서 그대로 이어간다
  const existing = store.roster.find(k => k.card === card && !k.deleted);
  if (existing) {
    alert('이미 등록된 카드예요: ' + existing.name + ' (' + gradeLabel(existing.grade) + ')');
    history.replaceState({ kidsAppNav: true }, ''); // 대기 모달 기록을 현재 상태로 교체(깊이 유지)
    return;
  }
  openKidModal(null, card, true); // 대기 모달과 같은 흐름이므로 기록을 새로 쌓지 않고 교체
}

// 환영 문구에는 성을 빼고 이름만 보여준다 (예: 김선화 -> 선화, 김한빛나 -> 빛나)
function givenNameOnly(name) {
  if (!name) return name;
  if (name.length >= 4) return name.slice(2); // 복성(2글자 성)으로 간주
  if (name.length >= 2) return name.slice(1);
  return name;
}
function handleCardScan(card) {
  const kid = store.roster.find(k => k.card === card && !k.deleted);
  if (!kid) { showWelcome('err', '등록되지 않은 카드예요', card); playErrSound(); return; }
  const att = store.todayAtt;
  if (att[card] && att[card].status === '출석') {
    showWelcome('dup', givenNameOnly(kid.name), '이미 출석 처리됐어요');
    playDing();
    return;
  }
  showWelcome('ok', givenNameOnly(kid.name), '환영합니다!');
  playDing();
  pushAttendance(card, kid.name, kid.grade, '출석', '').catch(() => {});
}

function showWelcome(kind, name, sub) {
  const area = document.getElementById('welcomeArea');
  const title = document.querySelector('.centerArea .title');
  const guide = document.getElementById('guideText');
  area.className = 'centerArea ' + kind;
  if (kind === 'err') {
    title.innerHTML = '미등록 카드입니다.';
    guide.textContent = '';
  } else if (kind === 'dup') {
    title.innerHTML = name + '는<br>이미 출석했어요!';
    guide.textContent = '';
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

// 오디오는 브라우저 자동재생 정책 때문에 화면을 한 번이라도 탭해야 소리가 풀린다.
// 매번 새로 만들지 않고 하나를 계속 재사용 + 꺼져있으면(suspended) 깨워서 쓴다.
let audioCtx = null;
const dingAudio = new Audio('assets/ding.mp3');
dingAudio.preload = 'auto';
function unlockAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) {}
  try {
    // 모바일 브라우저는 첫 재생이 '사용자 제스처' 중이어야 허용되므로,
    // 화면을 처음 탭할 때 한 번 재생→즉시 정지해서 이후 자동 재생이 막히지 않게 풀어둔다.
    if (!dingAudio._unlocked) {
      dingAudio.muted = true;
      const p = dingAudio.play();
      if (p && p.then) p.then(() => { dingAudio.pause(); dingAudio.currentTime = 0; dingAudio.muted = false; }).catch(() => { dingAudio.muted = false; });
      dingAudio._unlocked = true;
    }
  } catch (e) {}
}
function playDing() {
  unlockAudio();
  try {
    dingAudio.currentTime = 0;
    dingAudio.play().catch(() => {});
    return;
  } catch (e) {}
  // 혹시 파일 재생이 실패하면 예전 방식(신호음)으로 대체
  try {
    if (!audioCtx) return;
    const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = 880;
    o.connect(g); g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0.15, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
    o.start(); o.stop(audioCtx.currentTime + 0.5);
  } catch (e) {}
}
// 미등록 카드 전용 알림음 — 낮은 '부우-' 두 번 (출석 띵동 소리와 확실히 구분)
function playErrSound() {
  unlockAudio();
  try {
    if (!audioCtx) return;
    [0, 0.22].forEach(delay => {
      const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
      o.type = 'square'; o.frequency.value = 220;
      o.connect(g); g.connect(audioCtx.destination);
      const t = audioCtx.currentTime + delay;
      g.gain.setValueAtTime(0.12, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
      o.start(t); o.stop(t + 0.18);
    });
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
  // 방문자(카드번호가 '방문-'로 시작)는 재적·결석에는 안 들어가지만, 출석 인원에는 더해서 보여준다. 예) 31(1)
  let visitorCount = 0;
  Object.keys(att).forEach(card => {
    if (card.indexOf('방문-') === 0 && att[card].status === '출석') visitorCount++;
  });
  const presentLabel = visitorCount > 0 ? ((present + visitorCount) + '(' + visitorCount + ')') : present;
  document.getElementById('presentCount').textContent = presentLabel;
  document.getElementById('absentCount').textContent = absent;
}

// ===== 학년별 필터 칩 =====
const GRADE_FILTER_OPTS_ALL = [{ v: 'all', l: '전체' }, { v: 1, l: '1학년' }, { v: 2, l: '2학년' },
  { v: 3, l: '3학년' }, { v: 4, l: '4학년' }, { v: 5, l: '5학년' }, { v: -2, l: '교사' }];
const GRADE_FILTER_OPTS_KIDS = GRADE_FILTER_OPTS_ALL.filter(o => o.v !== -2);
const GRADE_FILTER_OPTS_NO_ALL = GRADE_FILTER_OPTS_ALL.filter(o => o.v !== 'all');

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
function openNameList(kind) {
  listKind = kind;
  document.getElementById('listTitle').textContent = kind === 'present' ? '출석한 친구들' : '결석한 친구들';
  renderNameList();
  showScreen('screenList');
}
function renderNameList() {
  const att = store.todayAtt;
  const roster = store.roster.filter(k => !k.deleted && k.grade !== -2);
  const names = roster.filter(k => {
    const a = att[k.card];
    return listKind === 'present' ? (a && a.status === '출석') : !(a && a.status === '출석');
  }).sort(sortByGradeThenName);
  // 출석한 친구들 목록에는 방문자(카드번호가 '방문-'로 시작)도 함께 보여준다.
  const visitorNames = listKind === 'present'
    ? Object.keys(att).filter(card => card.indexOf('방문-') === 0 && att[card].status === '출석').map(card => att[card].name)
    : [];
  const box = document.getElementById('nameList');
  box.innerHTML = '';
  if (!names.length && !visitorNames.length) {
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
    const cells = grouped[g].map(n => '<div class="nameCell">' + n + '</div>').join('');
    row.innerHTML = '<div class="gradeGroupLabel">' + g + ' <span class="gradeGroupCount">(' + grouped[g].length + '명)</span></div>' +
      '<div class="nameGrid4">' + cells + '</div>';
    box.appendChild(row);
  });
  if (visitorNames.length) {
    const row = document.createElement('div');
    row.className = 'gradeGroup';
    const cells = visitorNames.map(n => '<div class="nameCell">' + n + '</div>').join('');
    row.innerHTML = '<div class="gradeGroupLabel">방문자 <span class="gradeGroupCount">(' + visitorNames.length + '명)</span></div>' +
      '<div class="nameGrid4">' + cells + '</div>';
    box.appendChild(row);
  }
}

// ===== 명단 관리 =====
let rosterGradeFilter = 1;
function renderRosterList() {
  buildGradeFilterRow('rosterGradeFilter', GRADE_FILTER_OPTS_NO_ALL, rosterGradeFilter, v => { rosterGradeFilter = v; renderRosterList(); });
  const list = document.getElementById('rosterList');
  let roster = store.roster.filter(k => !k.deleted);
  roster = roster.filter(k => k.grade === rosterGradeFilter);
  roster.sort(sortByGradeThenName);
  list.innerHTML = '';
  if (!roster.length) { list.innerHTML = '<div class="emptyHint">등록된 친구가 없어요</div>'; return; }
  roster.forEach(k => {
    const row = document.createElement('div');
    row.className = 'rosterRow';
    row.innerHTML = '<span class="grade">' + gradeLabel(k.grade) + '</span><span class="name">' + k.name + '</span>' +
      (k.guardian ? '<span class="guardian">보호자: ' + k.guardian + '</span>' : '');
    row.addEventListener('click', () => openKidModal(k));
    list.appendChild(row);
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
function openKidModal(kid, presetCard, replaceNav) {
  editingCard = kid ? kid.card : null;
  document.getElementById('kidModalTitle').textContent = kid ? '📇 카드 수정' : '📇 카드 등록';
  document.getElementById('kidCard').value = kid ? kid.card : (presetCard || '');
  document.getElementById('kidCard').disabled = !!kid || !!presetCard;
  document.getElementById('kidName').value = kid ? kid.name : '';
  document.getElementById('kidGuardian').value = kid ? (kid.guardian || '') : '';
  selectedGrade = kid ? kid.grade : 1;
  buildGradeRow();
  document.getElementById('kidDelete').style.display = kid ? 'inline-block' : 'none';
  document.getElementById('modalKid').classList.add('active');
  // 카드 등록 대기 모달 다음 단계로 이어지는 경우엔 히스토리를 새로 쌓지 않고 교체한다
  // (대기 화면 + 입력 화면을 하나의 흐름으로 취급 → 뒤로가기 한 번으로 전체가 닫힘)
  if (replaceNav) history.replaceState({ kidsAppNav: true }, ''); else pushNav();
  if (presetCard) setTimeout(() => { try { document.getElementById('kidName').focus(); } catch (e) {} }, 100);
}
function closeKidModal() { history.back(); }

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
// 연락처가 보호자 것인지 아이 본인 것인지 선택 (기본값: 보호자)
let selectedContactWho = '보호자';
function buildVisitorContactWhoRow() {
  const row = document.getElementById('vContactWhoRow');
  row.innerHTML = '';
  ['보호자', '아이'].forEach(who => {
    const el = document.createElement('div');
    el.className = 'g' + (who === selectedContactWho ? ' sel' : '');
    el.textContent = who;
    el.addEventListener('click', () => { selectedContactWho = who; buildVisitorContactWhoRow(); });
    row.appendChild(el);
  });
}
function openVisitorModal() {
  document.getElementById('vName').value = '';
  selectedVisitorGrade = -1;
  buildVisitorGradeRow();
  selectedContactWho = '보호자';
  buildVisitorContactWhoRow();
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
  if (phone) noteParts.push('연락처(' + selectedContactWho + '):' + phone);
  if (inviter) noteParts.push('전도:' + inviter);
  history.back();
  showWelcome('ok', name, '환영합니다!');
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

// ===== 매주 출석/결석 현황 =====
function weekdayLabel(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d.getTime())) return '';
  return ['일', '월', '화', '수', '목', '금', '토'][d.getDay()] + '요일';
}
async function loadWeeklyStats() {
  const list = document.getElementById('weeklyList');
  const cfg = store.cfg;
  if (!cfg.url) { list.innerHTML = '<div class="weeklyEmpty">구글시트 연결이 필요해요</div>'; return; }
  list.innerHTML = '<div class="weeklyEmpty">불러오는 중...</div>';
  try {
    const r = await apiGet({ action: 'weekly', token: cfg.token });
    if (!r.ok) throw new Error(r.error || '불러오기 실패');
    const weeks = r.weeks || [];
    if (!weeks.length) { list.innerHTML = '<div class="weeklyEmpty">아직 기록이 없어요</div>'; return; }
    list.innerHTML = weeks.map(w => {
      const names = (w.absentNames || []).join(', ') || '-';
      const visitorNames = (w.visitorNames || []).join(', ');
      const presentLabel = w.visitors > 0 ? (w.present + '(' + w.visitors + ')') : w.present;
      return '<div class="weeklyRow">'
        + '<div class="weeklyTop">'
        + '<div class="weeklyDate">' + w.date + ' (' + weekdayLabel(w.date) + ')</div>'
        + '<div class="weeklyCounts"><span class="p">출석 ' + presentLabel + '</span><span class="a">결석 ' + w.absent + '</span></div>'
        + '</div>'
        + '<button class="weeklyDetailBtn">자세히</button>'
        + '<div class="weeklyAbsentNames">결석: ' + names + (visitorNames ? '<br>방문자: ' + visitorNames : '') + '</div>'
        + '</div>';
    }).join('');
  } catch (e) {
    list.innerHTML = '<div class="weeklyEmpty">불러오기 실패</div>';
  }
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
  document.getElementById('btnWeeklyStats').addEventListener('click', () => { openModal('modalWeekly'); loadWeeklyStats(); });
  document.getElementById('btnWeeklyClose').addEventListener('click', () => history.back());
  document.getElementById('weeklyList').addEventListener('click', (e) => {
    const btn = e.target.closest('.weeklyDetailBtn');
    if (!btn) return;
    const box = btn.closest('.weeklyRow').querySelector('.weeklyAbsentNames');
    const opening = !box.classList.contains('show');
    box.classList.toggle('show', opening);
    btn.textContent = opening ? '접기' : '자세히';
  });
  document.getElementById('btnTopRefresh').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.style.opacity = '0.5';
    await syncAll().catch(() => {});
    btn.disabled = false; btn.style.opacity = '';
  });
  document.getElementById('btnPresentList').addEventListener('click', () => openNameList('present'));
  document.getElementById('btnAbsentList').addEventListener('click', () => openNameList('absent'));
  document.getElementById('btnAddKidMain').addEventListener('click', startCardRegistration);
  document.getElementById('btnVisitorMain').addEventListener('click', openVisitorModal);

  // 설정 메뉴
  document.getElementById('btnSettingsClose').addEventListener('click', () => history.back());
  document.getElementById('miRoster').addEventListener('click', () => { closeModal('modalSettings'); renderRosterList(); showScreen('screenRoster'); });
  document.getElementById('miManual').addEventListener('click', () => { closeModal('modalSettings'); renderManualList(); showScreen('screenManual'); });
  document.getElementById('btnManualClose').addEventListener('click', () => history.back());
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

  document.getElementById('btnConnectClose').addEventListener('click', () => history.back());
  document.getElementById('btnSaveCfg').addEventListener('click', async () => {
    const url = document.getElementById('cfgUrl').value.trim();
    const token = document.getElementById('cfgToken').value.trim();
    store.cfg = { url, token };
    const status = document.getElementById('cfgStatus');
    status.textContent = '연결 확인 중...';
    try { await syncAll(); status.textContent = '연결 완료! 명단 ' + store.roster.length + '명 받아왔어요.'; }
    catch (e) { status.textContent = '연결 실패: ' + e.message; }
  });

  document.getElementById('btnFontClose').addEventListener('click', () => history.back());
  document.getElementById('fontSizeRange').addEventListener('input', e => { store.fontScale = e.target.value; applyFontScale(); });

  // 명단 관리 화면
  document.getElementById('btnRosterClose').addEventListener('click', () => history.back());
  document.getElementById('btnAddKid').addEventListener('click', startCardRegistration);
  document.getElementById('btnCardWaitCancel').addEventListener('click', cancelCardRegistration);
  document.getElementById('kidCancel').addEventListener('click', closeKidModal);
  document.getElementById('kidSave').addEventListener('click', saveKid);
  document.getElementById('kidDelete').addEventListener('click', deleteKid);

  // 출석/결석 목록 화면
  document.getElementById('btnListClose').addEventListener('click', () => history.back());

  // 방문자 등록
  document.getElementById('btnVisitorClose').addEventListener('click', () => history.back());
  document.getElementById('btnVisitorSave').addEventListener('click', saveVisitor);

  showScreen('screenMain');
  if (store.cfg.url) syncAll().catch(() => {});
  maybeAutoClose().catch(() => {});
  setInterval(() => { if (store.cfg.url) syncAll().catch(() => {}); }, SYNC_MS);
  setInterval(() => { retryPendingAttendance().catch(() => {}); }, 10000);
  window.addEventListener('online', () => { retryPendingAttendance().catch(() => {}); });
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
