// 실제 조회(GitHub Actions)와 합성 재생(브라우저)이 함께 쓰는 정규화·저장·계산 로직.
// 같은 함수를 쓰기 때문에, 합성 재생에서 확인한 저장·실패·계산 규칙이 실제 조회에도 그대로 적용된다.

export const TIMEZONE = 'Asia/Seoul';

export const NORMALIZED_KEYS = Object.freeze([
  'signal_id',
  'normalized_value',
  'unit',
  'source_name',
  'source_url',
  'source_time',
  'fetched_at',
  'record_timezone',
  'record_date'
]);

export const ERROR_CODES = Object.freeze(['timeout', 'auth', 'rate_limit', 'offline', 'schema_error']);

// 실제 원천 설정: 비밀키가 필요 없는 공개 API
export const LIVE_SOURCE = Object.freeze({
  signal_id: 'usd-krw',
  unit: 'KRW/USD',
  source_name: 'Frankfurter (유럽중앙은행 ECB 기준환율)',
  source_url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=KRW',
  base: 'USD',
  deadline_ms: 10000
});

// 참고 통화: 주 지표(USD/KRW)와 같은 저장·실패 규칙을 쓰지만 제출용 영수증에는 넣지 않는다.
const extra = (code, name) => Object.freeze({
  code,
  name_ko: name,
  base: code,
  signal_id: `${code.toLowerCase()}-krw`,
  unit: `KRW/${code}`,
  source_name: LIVE_SOURCE.source_name,
  source_url: `https://api.frankfurter.dev/v1/latest?base=${code}&symbols=KRW`,
  deadline_ms: LIVE_SOURCE.deadline_ms
});
export const EXTRA_SOURCES = Object.freeze([
  extra('JPY', '일본 엔'),
  extra('CNY', '중국 위안'),
  extra('EUR', '유로')
]);

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function kstDate(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) throw new TypeError('fetched_at must be a valid ISO-8601 date-time');
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export class SchemaError extends Error {}

export function validateNormalizedReading(reading) {
  if (!reading || typeof reading !== 'object' || Array.isArray(reading)) {
    throw new SchemaError('normalized reading must be an object');
  }
  const actual = Object.keys(reading).sort();
  const expected = [...NORMALIZED_KEYS].sort();
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new SchemaError(`normalized reading keys must be exactly: ${NORMALIZED_KEYS.join(', ')}`);
  }
  if (typeof reading.signal_id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(reading.signal_id) || reading.signal_id.length > 100) {
    throw new SchemaError('signal_id is invalid');
  }
  if (typeof reading.normalized_value !== 'number' || !Number.isFinite(reading.normalized_value)) {
    throw new SchemaError('normalized_value must be a finite number');
  }
  for (const field of ['unit', 'source_name']) {
    if (typeof reading[field] !== 'string' || reading[field].trim() === '') {
      throw new SchemaError(`${field} must be a non-empty string`);
    }
  }
  if (reading.unit.length > 24) throw new SchemaError('unit is too long');
  let url;
  try {
    url = new URL(reading.source_url);
  } catch {
    throw new SchemaError('source_url must be an absolute URL');
  }
  if (url.protocol !== 'https:') throw new SchemaError('source_url must use HTTPS');
  if (reading.source_time !== null && (typeof reading.source_time !== 'string' || Number.isNaN(new Date(reading.source_time).getTime()))) {
    throw new SchemaError('source_time must be a valid date-time or null');
  }
  if (typeof reading.fetched_at !== 'string' || Number.isNaN(new Date(reading.fetched_at).getTime())) {
    throw new SchemaError('fetched_at must be a valid date-time');
  }
  if (reading.record_timezone !== TIMEZONE) throw new SchemaError('record_timezone must be Asia/Seoul');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reading.record_date) || reading.record_date !== kstDate(reading.fetched_at)) {
    throw new SchemaError('record_date must be the Asia/Seoul date derived from fetched_at');
  }
  return true;
}

export function emptyState() {
  return {
    schema_version: 'aleph-t04-evaluation-state-v1',
    daily_readings: [],
    current_reading: null,
    status: null,
    last_delta: null,
    last_comparison: { state: 'insufficient', direction: null, magnitude: null, unit: null, signed: null },
    last_run: null,
    sequence: 0
  };
}

function decimalsOf(n) {
  const s = String(n);
  if (s.includes('e') || s.includes('E')) return 10;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

// 전일 대비 계산 규칙: (오늘 값 − 직전 날짜 값)을 두 값 중 더 긴 소수 자릿수에 맞춰 반올림한다.
// 두 값의 단위가 다르면 비교하지 않는다.
export function computeDelta(previousValue, currentValue) {
  const digits = Math.max(decimalsOf(previousValue), decimalsOf(currentValue));
  const signed = Number((currentValue - previousValue).toFixed(digits));
  return {
    signed: Object.is(signed, -0) ? 0 : signed,
    magnitude: Math.abs(signed),
    direction: signed > 0 ? 'increase' : signed < 0 ? 'decrease' : 'unchanged'
  };
}

export function comparisonFor(rows, current) {
  const previous = rows
    .filter((row) => row.signal_id === current.signal_id && row.record_date < current.record_date)
    .sort((a, b) => b.record_date.localeCompare(a.record_date))[0];
  if (!previous) return { state: 'insufficient', direction: null, magnitude: null, unit: null, signed: null };
  if (previous.unit !== current.unit) return { state: 'unit_mismatch', direction: null, magnitude: null, unit: null, signed: null };
  const d = computeDelta(previous.normalized_value, current.normalized_value);
  return {
    state: 'comparable',
    direction: d.direction,
    magnitude: d.magnitude,
    signed: d.signed,
    unit: current.unit,
    previous_record_date: previous.record_date,
    previous_value: previous.normalized_value
  };
}

function recordIdFor(reading) {
  return `${reading.signal_id}-${reading.record_date}`;
}

// 같은 signal_id + record_date 는 새 행 없이 갱신, 다음 날짜는 새 행.
export function applySuccessfulReading(inputState, reading, runMeta = {}) {
  validateNormalizedReading(reading);
  const state = clone(inputState);
  const idx = state.daily_readings.findIndex(
    (row) => row.signal_id === reading.signal_id && row.record_date === reading.record_date
  );
  const existing = idx >= 0 ? state.daily_readings[idx] : null;
  const row = {
    record_id: existing ? existing.record_id : recordIdFor(reading),
    signal_id: reading.signal_id,
    record_date: reading.record_date,
    normalized_value: reading.normalized_value,
    unit: reading.unit,
    first_fetched_at: existing ? existing.first_fetched_at : reading.fetched_at,
    last_fetched_at: reading.fetched_at,
    reading: clone(reading)
  };
  if (idx >= 0) state.daily_readings[idx] = row;
  else state.daily_readings.push(row);
  state.daily_readings.sort((a, b) => a.record_date.localeCompare(b.record_date));

  state.current_reading = clone(reading);
  state.status = { freshness: 'fresh', error_code: 'none' };
  state.last_comparison = comparisonFor(state.daily_readings, row);
  state.last_delta = state.last_comparison.magnitude;
  state.sequence += 1;
  state.last_run = {
    fixture_id: runMeta.fixture_id || null,
    virtual_now: runMeta.virtual_now || reading.fetched_at,
    outcome: 'success',
    error_code: 'none',
    retry_after_seconds: null,
    detail: null
  };
  return state;
}

// 실패는 저장된 일별 값과 마지막 정상값을 건드리지 않고 상태만 stale 로 바꾼다.
export function applyError(inputState, errorCode, runMeta = {}) {
  if (!ERROR_CODES.includes(errorCode)) throw new TypeError(`unsupported error code: ${errorCode}`);
  const state = clone(inputState);
  state.status = { freshness: 'stale', error_code: errorCode };
  state.sequence += 1;
  state.last_run = {
    fixture_id: runMeta.fixture_id || null,
    virtual_now: runMeta.virtual_now || null,
    outcome: 'error',
    error_code: errorCode,
    retry_after_seconds: runMeta.retry_after_seconds ?? null,
    detail: runMeta.detail || null
  };
  return state;
}

// HTTP 결과를 오류 코드로 나눈다. 실제 조회와 합성 재생 모두 이 함수를 쓴다.
export function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 200 && status < 300) return null;
  return 'schema_error';
}

// 합성 fixture 한 건을 상태에 적용한다.
export function runFixture(inputState, fixture) {
  const t = fixture.transport;
  const retryAfter = t.headers && t.headers['retry-after'] ? Number(t.headers['retry-after']) : null;
  const meta = { fixture_id: fixture.fixture_id, virtual_now: fixture.virtual_now, retry_after_seconds: retryAfter };
  if (t.mode === 'timeout' || (t.delay_ms ?? 0) > t.deadline_ms) return applyError(inputState, 'timeout', meta);
  if (t.mode === 'offline') return applyError(inputState, 'offline', meta);
  const code = classifyHttpStatus(t.status);
  if (code) return applyError(inputState, code, meta);
  try {
    return applySuccessfulReading(inputState, fixture.payload, meta);
  } catch (err) {
    return applyError(inputState, 'schema_error', { ...meta, detail: String(err.message || err) });
  }
}

// ECB 기준환율 날짜(YYYY-MM-DD)를 원천 관측 시각으로 바꾼다.
// ECB는 매 영업일 중부유럽 시간 14:10 무렵 협의로 기준율을 정한다. 그 시각을 UTC ISO 문자열로 만든다.
export function ecbObservedAt(dateString) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) throw new SchemaError('date is not YYYY-MM-DD');
  const [y, m, d] = dateString.split('-').map(Number);
  // 14:10 을 Europe/Berlin 시간으로 해석: UTC 12:10 또는 13:10 중 Berlin 시계가 14:10 인 쪽
  for (const utcHour of [13, 12]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, utcHour, 10, 0));
    const hh = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(candidate);
    if (Number(hh) === 14) return candidate.toISOString();
  }
  throw new SchemaError('cannot derive ECB observation time');
}

// Frankfurter 원본 응답을 정규화한다. 형식이 다르면 SchemaError.
export function normalizeFrankfurter(raw, fetchedAt, source = LIVE_SOURCE) {
  if (!raw || typeof raw !== 'object') throw new SchemaError('response is not an object');
  if (raw.base !== source.base) throw new SchemaError(`base is not ${source.base}`);
  const value = raw.rates && raw.rates.KRW;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new SchemaError('rates.KRW is not a positive number');
  const reading = {
    signal_id: source.signal_id,
    normalized_value: value,
    unit: source.unit,
    source_name: source.source_name,
    source_url: source.source_url,
    source_time: ecbObservedAt(raw.date),
    fetched_at: fetchedAt,
    record_timezone: TIMEZONE,
    record_date: kstDate(fetchedAt)
  };
  validateNormalizedReading(reading);
  return reading;
}

// t04_day 영수증: 서버(GitHub Actions)가 기록한 시각과 네 가지 payload 필드
export function receiptFor(row) {
  return {
    canonical_kind: 't04_day',
    server_created_at: row.last_fetched_at,
    record_date: row.record_date,
    record_timezone: TIMEZONE,
    payload: {
      source_url: row.reading.source_url,
      source_observed_at: row.reading.source_time,
      normalized_value: row.normalized_value,
      unit: row.unit
    }
  };
}

export const ERROR_TEXT = Object.freeze({
  timeout: {
    title: '응답 지연 (timeout)',
    cause: '외부 원천이 제한 시간 안에 응답하지 않았습니다.',
    next: '잠시 기다린 뒤 다시 시도하세요. 아래 값은 마지막 정상값입니다.'
  },
  auth: {
    title: '원천 접근 거절 (auth · 401/403)',
    cause: '외부 데이터 원천이 요청을 거절했습니다. 이 화면의 로그인 문제가 아닙니다.',
    next: '원천의 이용 조건이나 주소가 바뀌었는지 확인해야 합니다. 다시 시도해도 같으면 관리자 확인이 필요합니다.'
  },
  rate_limit: {
    title: '호출 제한 (rate_limit · 429)',
    cause: '외부 원천의 호출 한도에 걸렸습니다.',
    next: '안내된 대기 시간이 지난 뒤 다시 시도하세요.'
  },
  offline: {
    title: '연결 끊김 (offline)',
    cause: '네트워크에 연결할 수 없어 원천에 닿지 못했습니다.',
    next: '인터넷 연결을 확인한 뒤 다시 시도하세요.'
  },
  schema_error: {
    title: '응답 형식 변경 (schema_error)',
    cause: '원천은 응답했지만 값의 형식이 예상과 달라 저장하지 않았습니다.',
    next: '원천의 응답 형식 변경을 확인해야 합니다. 형식이 고쳐질 때까지 마지막 정상값을 유지합니다.'
  }
});
