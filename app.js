import { ERROR_TEXT, EXTRA_SOURCES, TIMEZONE, emptyState, runFixture } from './core.js';

const FIXTURE_FILES = [
  'normal-d1-a.json', 'normal-d1-b.json', 'normal-d2.json',
  'timeout.json', 'auth-401.json', 'rate-429.json', 'offline.json', 'schema-break.json',
  'recover-d2.json'
];
const SCENARIOS = {
  success: ['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', 'T04-NORMAL-D2'],
  recovery: ['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', 'T04-TIMEOUT']
};

const DIRECTION_KO = { increase: '증가', decrease: '감소', unchanged: '변화 없음' };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function kstText(iso) {
  if (!iso) return '원천이 시각을 주지 않음';
  const d = new Date(iso);
  const f = new Intl.DateTimeFormat('ko-KR', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d);
  const p = Object.fromEntries(f.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} KST`;
}

function timeCell(iso) {
  if (!iso) return '<span class="muted">원천이 시각을 주지 않음</span>';
  return `${esc(kstText(iso))}<br><span class="mono muted">${esc(iso)}</span>`;
}

function signedText(n) {
  return (n > 0 ? '+' : '') + String(n);
}

function statusBadge(status) {
  if (!status) return '<span class="badge none">기록 없음</span>';
  if (status.freshness === 'fresh') return '<span class="badge fresh">● 최신 (fresh / none)</span>';
  return `<span class="badge stale">● 오래된 값 (stale / ${esc(status.error_code)})</span>`;
}

function deltaBlock(state) {
  const c = state.last_comparison;
  if (!state.current_reading) return '';
  if (!c || c.state === 'insufficient') {
    return `<div class="delta"><span class="muted">어제 대비 변화</span><br>비교할 이전 날짜 기록이 아직 없습니다. 다음 날짜에 조회하면 계산합니다.</div>`;
  }
  if (c.state === 'unit_mismatch') {
    return `<div class="delta">이전 기록과 단위가 달라 비교하지 않았습니다.</div>`;
  }
  const cls = c.direction === 'increase' ? 'up' : c.direction === 'decrease' ? 'down' : '';
  const arrow = c.direction === 'increase' ? '▲' : c.direction === 'decrease' ? '▼' : '■';
  return `<div class="delta">
    <span class="muted">어제 대비 변화 (${esc(c.previous_record_date)} → ${esc(state.current_reading.record_date)})</span><br>
    <strong class="${cls}">${arrow} ${esc(signedText(c.signed))} ${esc(c.unit)}</strong> · ${DIRECTION_KO[c.direction]}
    <div class="muted small">계산: ${esc(state.current_reading.normalized_value)} − ${esc(c.previous_value)} = ${esc(signedText(c.signed))} (저장된 두 값으로 다시 계산, 두 값 중 긴 소수 자릿수에 맞춰 반올림)</div>
  </div>`;
}

function errorBlock(state, onRetry) {
  if (!state.status || state.status.freshness !== 'stale') return '';
  const t = ERROR_TEXT[state.status.error_code];
  const run = state.last_run || {};
  const wait = state.status.error_code === 'rate_limit' && run.retry_after_seconds
    ? `<p>원천이 알려준 대기 시간: <strong>${esc(run.retry_after_seconds)}초</strong></p>` : '';
  const when = run.virtual_now ? `<p class="muted small">실패한 조회 시각: ${esc(kstText(run.virtual_now))}</p>` : '';
  const retry = onRetry ? '<button type="button" class="retry" data-retry>다시 시도</button>' : '';
  return `<div class="alert">
    <h4>이번 조회 실패 · ${esc(t.title)}</h4>
    <p>${esc(t.cause)}</p>
    <p><strong>다음 조치:</strong> ${esc(t.next)}</p>
    ${wait}${when}${retry}
  </div>`;
}

function renderBoard(el, state, { onRetry, emptyText } = {}) {
  const r = state.current_reading;
  if (!r) {
    el.innerHTML = `${statusBadge(state.status)}<p class="muted">${esc(emptyText || '아직 정상 기록이 없습니다.')}</p>${errorBlock(state, onRetry)}`;
  } else {
    const stale = state.status && state.status.freshness === 'stale';
    el.innerHTML = `
      <div class="value-row">
        ${statusBadge(state.status)}
        <span class="muted small">기록 날짜 ${esc(r.record_date)} (${esc(r.record_timezone)})</span>
      </div>
      <div class="value-row" style="margin-top:10px">
        <span class="value ${stale ? 'is-stale' : ''}" data-display-value>${esc(r.normalized_value)}</span>
        <span class="unit">${esc(r.unit)}</span>
        ${stale ? '<span class="badge stale">마지막 정상값 · 오래된 값</span>' : ''}
      </div>
      <dl class="meta">
        <div><dt>값</dt><dd>${esc(r.normalized_value)}</dd></div>
        <div><dt>단위</dt><dd>${esc(r.unit)}${r.unit === 'KRW/USD' ? ' (1달러당 원)' : ''}</dd></div>
        <div><dt>출처</dt><dd>${esc(r.source_name)}<br><a class="mono" href="${esc(r.source_url)}" rel="noopener">${esc(r.source_url)}</a></dd></div>
        <div><dt>출처 시각 (원천이 값을 관측·고시한 시각)</dt><dd>${timeCell(r.source_time)}</dd></div>
        <div><dt>조회 시각 (서버가 원천에서 받은 시각)</dt><dd>${timeCell(r.fetched_at)}</dd></div>
        <div><dt>기준 시간대</dt><dd>${esc(r.record_timezone)} (KST, UTC+09:00) · 일별 기록 날짜를 이 시간대로 정합니다</dd></div>
      </dl>
      ${errorBlock(state, onRetry)}
      ${deltaBlock(state)}
    `;
  }
  if (onRetry) {
    const b = el.querySelector('[data-retry]');
    if (b) b.addEventListener('click', onRetry);
  }
}

function renderRows(el, state, { links = false } = {}) {
  if (!state.daily_readings.length) {
    el.innerHTML = '<p class="muted">저장된 일별 기록이 없습니다.</p>';
    return;
  }
  const rows = state.daily_readings.map((row) => `
    <tr>
      <td>${esc(row.record_date)}</td>
      <td class="num">${esc(row.normalized_value)}</td>
      <td>${esc(row.unit)}</td>
      <td>${timeCell(row.reading.source_time)}</td>
      <td>${timeCell(row.last_fetched_at)}</td>
      <td class="mono">${esc(row.record_id)}</td>
      ${links ? `<td><a href="data/raw/${esc(row.record_date)}.json">원본 응답</a><br><a href="data/receipts/t04_day-${esc(row.record_date)}.json">t04_day 영수증</a></td>` : ''}
    </tr>`).join('');
  el.innerHTML = `<div class="table-scroll"><table>
    <thead><tr><th>기록 날짜 (KST)</th><th>값</th><th>단위</th><th>출처 시각</th><th>조회 시각</th><th>기록 ID</th>${links ? '<th>증거 파일</th>' : ''}</tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="muted small">저장된 일별 기록 ${state.daily_readings.length}건</p>`;
}

// ---------------- 실제 조회 ----------------
async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadLive() {
  const board = document.getElementById('live-board');
  const rowsEl = document.getElementById('live-rows');
  const matchEl = document.getElementById('live-match');
  let state;
  try {
    state = await getJson(`data/state.json?t=${Date.now()}`);
  } catch {
    state = emptyState();
  }
  renderBoard(board, state, { emptyText: '아직 실제 조회 기록이 없습니다. 첫 조회가 끝나면 여기에 표시됩니다.' });
  renderRows(rowsEl, state, { links: true });

  if (!state.daily_readings.length) {
    matchEl.innerHTML = '<p class="muted">대조할 기록이 없습니다.</p>';
    return;
  }
  const displayed = board.querySelector('[data-display-value]')?.textContent ?? '';
  const parts = await Promise.all(state.daily_readings.map(async (row) => {
    let rawValue = '불러오지 못함';
    let rawDate = '';
    try {
      const raw = await getJson(`data/raw/${row.record_date}.json?t=${Date.now()}`);
      const body = JSON.parse(raw.body_text);
      rawValue = body.rates.KRW;
      rawDate = body.date;
    } catch { /* 표시만 실패로 둔다 */ }
    const isCurrent = state.current_reading && state.current_reading.record_date === row.record_date;
    const screenValue = isCurrent ? displayed : String(row.normalized_value);
    const same = String(rawValue) === String(row.normalized_value) && String(row.normalized_value) === screenValue;
    return `<tr>
      <td>${esc(row.record_date)}</td>
      <td class="num">${esc(rawValue)}<br><span class="muted small">rates.KRW · 원천 기준일 ${esc(rawDate)}</span></td>
      <td class="num">${esc(row.normalized_value)}<br><span class="muted small">data/state.json</span></td>
      <td class="num">${esc(screenValue)}<br><span class="muted small">${isCurrent ? '위 실제 조회 화면' : '일별 기록 표'}</span></td>
      <td class="${same ? 'ok' : 'ng'}">${same ? '✓ 일치' : '✗ 불일치'}</td>
    </tr>`;
  }));
  matchEl.innerHTML = `<div class="table-scroll"><table>
    <thead><tr><th>기록 날짜</th><th>원본 응답</th><th>저장값</th><th>화면값</th><th>결과</th></tr></thead>
    <tbody>${parts.join('')}</tbody></table></div>`;
}

// ---------------- 참고 통화 ----------------
function extraCard(source, state) {
  const r = state && state.current_reading;
  const stale = state && state.status && state.status.freshness === 'stale';
  if (!r) {
    return `<article class="extra-card"><h3>${esc(source.name_ko)} <span class="mono muted">${esc(source.code)}</span></h3>
      ${statusBadge(state && state.status)}<p class="muted">아직 정상 기록이 없습니다.</p></article>`;
  }
  const per100 = source.code === 'JPY'
    ? `<div class="muted small">100엔당 약 ${esc((r.normalized_value * 100).toFixed(2))}원</div>` : '';
  const c = state.last_comparison;
  let delta;
  if (c && c.state === 'comparable') {
    const cls = c.direction === 'increase' ? 'up' : c.direction === 'decrease' ? 'down' : '';
    const arrow = c.direction === 'increase' ? '▲' : c.direction === 'decrease' ? '▼' : '■';
    delta = `<div class="delta">어제 대비 <strong class="${cls}">${arrow} ${esc(signedText(c.signed))}</strong> ${esc(c.unit)}
      <div class="muted small">${esc(c.previous_value)} (${esc(c.previous_record_date)}) → ${esc(r.normalized_value)} (${esc(r.record_date)})</div></div>`;
  } else {
    delta = '<div class="delta muted">어제 대비: 다음 날짜 조회 후 계산</div>';
  }
  const err = stale
    ? `<div class="alert"><h4>${esc(ERROR_TEXT[state.status.error_code].title)}</h4><p>${esc(ERROR_TEXT[state.status.error_code].next)}</p></div>` : '';
  return `<article class="extra-card">
    <h3>${esc(source.name_ko)} <span class="mono muted">${esc(source.code)}</span></h3>
    ${statusBadge(state.status)}
    <div class="value-row" style="margin-top:8px"><span class="value ${stale ? 'is-stale' : ''}">${esc(r.normalized_value)}</span><span class="unit">${esc(r.unit)}</span></div>
    ${per100}
    <dl>
      <dt>단위</dt><dd>${esc(r.unit)} (1${esc(source.code === 'JPY' ? '엔' : source.code === 'CNY' ? '위안' : '유로')}당 원)</dd>
      <dt>출처</dt><dd><a class="mono" href="${esc(r.source_url)}" rel="noopener">${esc(r.source_url)}</a></dd>
      <dt>출처 시각</dt><dd>${esc(kstText(r.source_time))}</dd>
      <dt>조회 시각</dt><dd>${esc(kstText(r.fetched_at))}</dd>
      <dt>기록 날짜 · 기준 시간대</dt><dd>${esc(r.record_date)} · ${esc(r.record_timezone)} · 저장 ${state.daily_readings.length}건</dd>
    </dl>
    ${err}${delta}
  </article>`;
}

async function loadExtras() {
  const el = document.getElementById('extra-board');
  let extras = { signals: {} };
  try {
    extras = await getJson(`data/extras.json?t=${Date.now()}`);
  } catch { /* 아직 없음 */ }
  el.innerHTML = EXTRA_SOURCES.map((src) => extraCard(src, extras.signals[src.signal_id])).join('');
}

// ---------------- 합성 재생 ----------------
const fixtures = {};
const fixtureOrder = [];
let replayState = emptyState();
const log = [];

function renderReplay() {
  const onRetry = replayState.status && replayState.status.freshness === 'stale'
    ? () => step('T04-RECOVER-D2', '다시 시도') : null;
  renderBoard(document.getElementById('replay-board'), replayState, { onRetry, emptyText: '초기화된 상태입니다. 위 버튼으로 fixture를 재생하세요.' });
  renderRows(document.getElementById('replay-rows'), replayState);
  document.getElementById('replay-log').innerHTML = log.map((l) => `<li>${l}</li>`).join('') || '<li class="muted">아직 재생하지 않았습니다.</li>';
}

function check(fx, state) {
  const e = fx.expected;
  const got = {
    freshness: state.status.freshness,
    error_code: state.status.error_code,
    row_count: state.daily_readings.length,
    stored_value: state.current_reading ? state.current_reading.normalized_value : null,
    delta: state.last_delta
  };
  const ok = Object.keys(got).every((k) => got[k] === e[k]);
  return { ok, got };
}

function step(id, label) {
  const fx = fixtures[id];
  replayState = runFixture(replayState, fx);
  const { ok, got } = check(fx, replayState);
  log.push(`${label ? `<strong>${esc(label)}</strong> → ` : ''}<span class="mono">${esc(id)}</span>: ${esc(got.freshness)} / ${esc(got.error_code)}, 행 ${got.row_count}건, 저장값 ${esc(got.stored_value)}, 변화 ${esc(got.delta)} — 기대값과 <span class="${ok ? 'ok' : 'ng'}">${ok ? '일치' : '불일치'}</span>`);
  renderReplay();
}

function reset() {
  replayState = emptyState();
  log.length = 0;
  log.push('<strong>reset</strong> — 합성 평가 상태를 빈 상태로 되돌림');
  renderReplay();
}

function runScenario(name) {
  reset();
  const ids = SCENARIOS[name] || ['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', name];
  ids.forEach((id) => step(id));
}

async function initReplay() {
  const loaded = await Promise.all(FIXTURE_FILES.map((f) => getJson(`fixtures/${f}`)));
  loaded.forEach((fx) => { fixtures[fx.fixture_id] = fx; fixtureOrder.push(fx.fixture_id); });
  const select = document.getElementById('fixture-select');
  select.innerHTML = fixtureOrder.map((id) => fixtures[id])
    .map((fx) => `<option value="${esc(fx.fixture_id)}">${esc(fx.fixture_id)} — ${esc(fx.description_ko)}</option>`).join('');
  document.getElementById('fixture-run').addEventListener('click', () => step(select.value));
  document.getElementById('replay-reset').addEventListener('click', reset);
  document.querySelectorAll('[data-scenario]').forEach((b) => b.addEventListener('click', () => runScenario(b.dataset.scenario)));
  reset();
}

document.getElementById('live-reload').addEventListener('click', () => { loadLive(); loadExtras(); });
loadLive();
loadExtras();
initReplay().catch((err) => {
  document.getElementById('replay-board').innerHTML = `<p class="ng">fixture를 불러오지 못했습니다: ${esc(err.message)}</p>`;
});
