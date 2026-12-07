// 실제 공개 원천(Frankfurter, ECB 기준환율)에서 환율을 조회해 일별 저장소(data/)에 기록한다.
// 주 지표 USD/KRW 는 제출용 영수증까지 남기고, 참고 통화(JPY·CNY·EUR)는 같은 규칙으로 따로 저장한다.
// GitHub Actions 서버에서 실행되며, 비밀키가 필요 없다.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXTRA_SOURCES,
  LIVE_SOURCE,
  SchemaError,
  applyError,
  applySuccessfulReading,
  classifyHttpStatus,
  emptyState,
  kstDate,
  normalizeFrankfurter,
  receiptFor
} from '../core.js';

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

// 임시 파일에 쓴 뒤 이름을 바꿔서, 중간에 끊겨도 반쯤 쓰인 파일이 남지 않게 한다.
async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(tmp, file);
}

// 원천 한 곳을 조회해 성공이면 정규화 값, 실패면 오류 코드를 돌려준다.
async function fetchSource(source, { fetchImpl, now, deadlineMs }) {
  const startedAt = now().toISOString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let response;
  let bodyText;
  try {
    response = await fetchImpl(source.source_url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'daily-rate-board (ALEPH T04 assignment)' }
    });
    bodyText = await response.text();
  } catch (err) {
    clearTimeout(timer);
    const code = err.name === 'AbortError' || err.name === 'TimeoutError' ? 'timeout' : 'offline';
    return { ok: false, code, meta: { virtual_now: startedAt, detail: String(err.message || err) } };
  }
  clearTimeout(timer);

  const fetchedAt = now().toISOString();
  const httpCode = classifyHttpStatus(response.status);
  if (httpCode) {
    const retryAfter = response.headers.get('retry-after');
    return {
      ok: false,
      code: httpCode,
      meta: { virtual_now: fetchedAt, retry_after_seconds: retryAfter ? Number(retryAfter) : null, detail: `HTTP ${response.status}` }
    };
  }
  try {
    const reading = normalizeFrankfurter(JSON.parse(bodyText), fetchedAt, source);
    return {
      ok: true,
      reading,
      raw: { request_url: source.source_url, fetched_at: fetchedAt, http_status: response.status, body_text: bodyText }
    };
  } catch (err) {
    const detail = err instanceof SchemaError ? err.message : `JSON parse error: ${err.message}`;
    return { ok: false, code: 'schema_error', meta: { virtual_now: fetchedAt, detail } };
  }
}

function applyResult(state, result) {
  return result.ok
    ? applySuccessfulReading(state, result.reading, { virtual_now: result.reading.fetched_at })
    : applyError(state, result.code, result.meta);
}

export async function runLive({ now = () => new Date(), fetchImpl = fetch, dataDir, maxLiveDays = 2, deadlineMs = LIVE_SOURCE.deadline_ms } = {}) {
  const stateFile = path.join(dataDir, 'state.json');
  const extrasFile = path.join(dataDir, 'extras.json');
  let state = await readJson(stateFile, emptyState());
  const today = kstDate(now().toISOString());

  // 제출용 실제 기록은 서로 다른 날짜 정확히 2건이므로, 2건이 찬 뒤 새 날짜 행은 만들지 않는다.
  const dates = new Set(state.daily_readings.map((row) => row.record_date));
  if (!dates.has(today) && dates.size >= maxLiveDays) {
    return { outcome: 'skipped', reason: `이미 서로 다른 날짜 ${dates.size}건이 보존되어 새 날짜 행을 만들지 않습니다.`, state };
  }

  // 1) 주 지표 USD/KRW
  const opts = { fetchImpl, now, deadlineMs };
  const main = await fetchSource(LIVE_SOURCE, opts);
  state = applyResult(state, main);
  if (main.ok) {
    const date = main.reading.record_date;
    const row = state.daily_readings.find((r) => r.record_date === date);
    await writeJsonAtomic(path.join(dataDir, 'raw', `${date}.json`), main.raw);
    await writeJsonAtomic(path.join(dataDir, 'receipts', `t04_day-${date}.json`), receiptFor(row));
  }
  await writeJsonAtomic(stateFile, state);

  // 2) 참고 통화: 각각 독립된 상태로 저장, 실패해도 주 지표에 영향 없음
  const extras = await readJson(extrasFile, { signals: {} });
  const extraSummary = {};
  for (const source of EXTRA_SOURCES) {
    let s = extras.signals[source.signal_id] || emptyState();
    const r = await fetchSource(source, opts);
    s = applyResult(s, r);
    if (r.ok) {
      await writeJsonAtomic(path.join(dataDir, 'raw', 'extras', `${r.reading.record_date}-${source.code}.json`), r.raw);
    }
    extras.signals[source.signal_id] = s;
    extraSummary[source.code] = r.ok ? r.reading.normalized_value : r.code;
  }
  await writeJsonAtomic(extrasFile, extras);

  return main.ok
    ? { outcome: 'success', record_date: main.reading.record_date, value: main.reading.normalized_value, extras: extraSummary, state, extrasState: extras }
    : { outcome: 'error', error_code: main.code, extras: extraSummary, state, extrasState: extras };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const result = await runLive({ dataDir });
  const { state, extrasState, ...summary } = result;
  console.log(JSON.stringify(summary));
  console.log('status:', JSON.stringify(state.status), 'rows:', state.daily_readings.length);
}
