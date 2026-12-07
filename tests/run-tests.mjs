// 합성 fixture 재생 + 합성 시계(mock clock)로 실제 조회 경로를 검사한다.
// 실행: node tests/run-tests.mjs
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDelta, emptyState, ecbObservedAt, runFixture } from '../core.js';
import { runLive } from '../scripts/fetch-live.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
let passes = 0;
function check(name, cond, extra = '') {
  if (cond) passes += 1;
  else {
    failures += 1;
    console.log(`FAIL ${name} ${extra}`);
  }
}

// ---------- 1. 공개 fixture 재생 ----------
const files = (await readdir(path.join(root, 'fixtures'))).filter((f) => f.endsWith('.json'));
const fixtures = {};
for (const f of files) {
  const fx = JSON.parse(await readFile(path.join(root, 'fixtures', f), 'utf8'));
  fixtures[fx.fixture_id] = fx;
}
check('fixture count', Object.keys(fixtures).length === 9);

function play(ids) {
  let state = emptyState();
  const trail = [];
  for (const id of ids) {
    state = runFixture(state, fixtures[id]);
    trail.push({ id, state });
  }
  return trail;
}

function verify(step) {
  const { id, state } = step;
  const e = fixtures[id].expected;
  check(`${id} freshness`, state.status.freshness === e.freshness, state.status.freshness);
  check(`${id} error_code`, state.status.error_code === e.error_code, state.status.error_code);
  check(`${id} row_count`, state.daily_readings.length === e.row_count, String(state.daily_readings.length));
  check(`${id} stored_value`, state.current_reading && state.current_reading.normalized_value === e.stored_value);
  check(`${id} delta`, state.last_delta === e.delta, String(state.last_delta));
  if (e.record_date) check(`${id} record_date`, state.current_reading.record_date === e.record_date);
}

const success = play(['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', 'T04-NORMAL-D2']);
success.forEach(verify);
check('D1-B same record id', success[0].state.daily_readings[0].record_id === success[1].state.daily_readings[0].record_id);

for (const failId of ['T04-TIMEOUT', 'T04-AUTH-401', 'T04-RATE-429', 'T04-OFFLINE', 'T04-SCHEMA-BREAK']) {
  const trail = play(['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', failId]);
  verify(trail[2]);
  check(`${failId} keeps row untouched`, JSON.stringify(trail[1].state.daily_readings) === JSON.stringify(trail[2].state.daily_readings));
}

const recovery = play(['T04-NORMAL-D1-A', 'T04-NORMAL-D1-B', 'T04-TIMEOUT', 'T04-RECOVER-D2']);
recovery.forEach(verify);
check('recover adds exactly one 2026-08-25 row', recovery[3].state.daily_readings.filter((r) => r.record_date === '2026-08-25').length === 1);
check('recover signed delta +15', recovery[3].state.last_comparison.signed === 15);

// ---------- 2. 계산 규칙 ----------
check('delta float-safe', computeDelta(1468.2, 1471.43).signed === 3.23);
check('delta negative', computeDelta(1471.43, 1470).signed === -1.43);
check('ecb winter time', ecbObservedAt('2026-12-04') === '2026-12-04T13:10:00.000Z');
check('ecb summer time', ecbObservedAt('2026-08-24') === '2026-08-24T12:10:00.000Z');

// ---------- 3. 합성 시계로 실제 조회 경로 검사 (네트워크 사용 안 함) ----------
function fakeResponse(status, body, headers = {}) {
  return {
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}
const okBody = (rate, date, base = 'USD') => ({ amount: 1.0, base, date, rates: { KRW: rate } });
const EXTRA_RATES = { JPY: 8.4721, CNY: 185.32, EUR: 1530.1 };
// URL 의 base 를 보고 통화별 응답을 돌려주는 가짜 원천
const byUrl = (usdRate, date, bump = 0) => async (url) => {
  const base = new URL(url).searchParams.get('base');
  const rate = base === 'USD' ? usdRate : Number((EXTRA_RATES[base] + bump).toFixed(4));
  return fakeResponse(200, okBody(rate, date, base));
};

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 't04-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await withTempDir(async (dir) => {
  const clock = (iso) => () => new Date(iso);
  // 같은 KST 날짜(12/7)에 3번 성공 → 행 1개
  await runLive({ dataDir: dir, now: clock('2026-12-07T07:00:00Z'), fetchImpl: byUrl(1468.2, '2026-12-04') });
  await runLive({ dataDir: dir, now: clock('2026-12-07T10:00:00Z'), fetchImpl: byUrl(1468.3, '2026-12-04') });
  let r = await runLive({ dataDir: dir, now: clock('2026-12-07T14:59:00Z'), fetchImpl: byUrl(1468.2, '2026-12-04') });
  check('mock same day 3x → 1 row', r.state.daily_readings.length === 1);
  check('mock same day keeps first_fetched_at', r.state.daily_readings[0].first_fetched_at === '2026-12-07T07:00:00.000Z');

  // KST 자정 직후(UTC 15:00 = KST 다음날 00:00) → 새 행
  r = await runLive({ dataDir: dir, now: clock('2026-12-07T15:00:00Z'), fetchImpl: byUrl(1471.43, '2026-12-07', 0.01) });
  check('mock next KST day → 2 rows', r.state.daily_readings.length === 2);
  check('mock next day record_date', r.state.daily_readings[1].record_date === '2026-12-08');
  check('mock delta', r.state.last_comparison.signed === 3.23);
  for (const code of ['jpy', 'cny', 'eur']) {
    const es = r.extrasState.signals[`${code}-krw`];
    check(`extra ${code} 2 rows`, es.daily_readings.length === 2, String(es.daily_readings.length));
    check(`extra ${code} fresh`, es.status.freshness === 'fresh');
    check(`extra ${code} delta`, es.last_comparison.signed === 0.01, String(es.last_comparison.signed));
  }
  check('extra unit', r.extrasState.signals['jpy-krw'].current_reading.unit === 'KRW/JPY');

  // 주 지표만 실패해도 참고 통화는 독립적으로 갱신, 주 지표 값은 보존
  r = await runLive({ dataDir: dir, now: clock('2026-12-08T00:30:00Z'), fetchImpl: async (url) =>
    new URL(url).searchParams.get('base') === 'USD' ? fakeResponse(429, {}, { 'retry-after': '60' }) : byUrl(0, '2026-12-07', 0.01)(url) });
  check('main fail isolated', r.state.status.error_code === 'rate_limit' && r.extrasState.signals['eur-krw'].status.freshness === 'fresh');

  // 실패 5종: 행·값 보존 + stale
  const before = JSON.stringify(r.state.daily_readings);
  const cases = [
    ['timeout', (url, opt) => new Promise((_, rej) => opt.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))))],
    ['auth', async () => fakeResponse(401, { message: 'no' })],
    ['auth', async () => fakeResponse(403, { message: 'no' })],
    ['rate_limit', async () => fakeResponse(429, { message: 'slow' }, { 'retry-after': '60' })],
    ['offline', async () => { throw new TypeError('fetch failed'); }],
    ['schema_error', async () => fakeResponse(200, { base: 'USD', date: '2026-12-07', rates: { KRW: '1471' } })],
    ['schema_error', async () => fakeResponse(200, '<html>not json</html>')]
  ];
  for (const [code, impl] of cases) {
    r = await runLive({ dataDir: dir, now: clock('2026-12-08T01:00:00Z'), fetchImpl: impl, deadlineMs: 50 });
    check(`mock ${code} status`, r.state.status.freshness === 'stale' && r.state.status.error_code === code, JSON.stringify(r.state.status));
    check(`mock ${code} keeps rows`, JSON.stringify(r.state.daily_readings) === before);
    check(`mock ${code} keeps last good`, r.state.current_reading.normalized_value === 1471.43);
  }

  // 3번째 날짜는 만들지 않음 (정확히 2건 보존)
  r = await runLive({ dataDir: dir, now: clock('2026-12-09T01:00:00Z'), fetchImpl: byUrl(1475, '2026-12-08') });
  check('mock third day skipped', r.outcome === 'skipped' && r.state.daily_readings.length === 2);

  // 영수증 = 저장값
  const receipt = JSON.parse(await readFile(path.join(dir, 'receipts', 't04_day-2026-12-08.json'), 'utf8'));
  check('receipt kind', receipt.canonical_kind === 't04_day');
  check('receipt value', receipt.payload.normalized_value === 1471.43 && receipt.payload.unit === 'KRW/USD');
  check('receipt observed_at', receipt.payload.source_observed_at === '2026-12-07T13:10:00.000Z');
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
