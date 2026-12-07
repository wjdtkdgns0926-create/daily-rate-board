// 실제 공개 원천(Frankfurter, ECB 기준환율)에서 USD/KRW 를 조회해 일별 저장소(data/)에 기록한다.
// GitHub Actions 서버에서 실행되며, 비밀키가 필요 없다.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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

export async function runLive({ now = () => new Date(), fetchImpl = fetch, dataDir, maxLiveDays = 2, deadlineMs = LIVE_SOURCE.deadline_ms } = {}) {
  const stateFile = path.join(dataDir, 'state.json');
  let state = await readJson(stateFile, emptyState());
  const startedAt = now().toISOString();
  const today = kstDate(startedAt);

  // 제출용 실제 기록은 서로 다른 날짜 정확히 2건이므로, 2건이 찬 뒤 새 날짜 행은 만들지 않는다.
  const dates = new Set(state.daily_readings.map((row) => row.record_date));
  if (!dates.has(today) && dates.size >= maxLiveDays) {
    return { outcome: 'skipped', reason: `이미 서로 다른 날짜 ${dates.size}건이 보존되어 새 날짜 행을 만들지 않습니다.`, state };
  }

  let response;
  let bodyText = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    response = await fetchImpl(LIVE_SOURCE.source_url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'daily-rate-board (ALEPH T04 assignment)' }
    });
    bodyText = await response.text();
  } catch (err) {
    clearTimeout(timer);
    const code = err.name === 'AbortError' || err.name === 'TimeoutError' ? 'timeout' : 'offline';
    state = applyError(state, code, { virtual_now: startedAt, detail: String(err.message || err) });
    await writeJsonAtomic(stateFile, state);
    return { outcome: 'error', error_code: code, state };
  }
  clearTimeout(timer);

  const fetchedAt = now().toISOString();
  const httpCode = classifyHttpStatus(response.status);
  if (httpCode) {
    const retryAfter = response.headers.get('retry-after');
    state = applyError(state, httpCode, {
      virtual_now: fetchedAt,
      retry_after_seconds: retryAfter ? Number(retryAfter) : null,
      detail: `HTTP ${response.status}`
    });
    await writeJsonAtomic(stateFile, state);
    return { outcome: 'error', error_code: httpCode, state };
  }

  let reading;
  try {
    reading = normalizeFrankfurter(JSON.parse(bodyText), fetchedAt);
  } catch (err) {
    const detail = err instanceof SchemaError ? err.message : `JSON parse error: ${err.message}`;
    state = applyError(state, 'schema_error', { virtual_now: fetchedAt, detail });
    await writeJsonAtomic(stateFile, state);
    return { outcome: 'error', error_code: 'schema_error', state };
  }

  state = applySuccessfulReading(state, reading, { virtual_now: fetchedAt });
  const row = state.daily_readings.find((r) => r.record_date === reading.record_date);

  // 원본 응답 · 영수증 · 상태를 같은 날짜 키로 저장 (같은 날 재실행이면 덮어쓰기)
  await writeJsonAtomic(path.join(dataDir, 'raw', `${reading.record_date}.json`), {
    request_url: LIVE_SOURCE.source_url,
    fetched_at: fetchedAt,
    http_status: response.status,
    body_text: bodyText
  });
  await writeJsonAtomic(path.join(dataDir, 'receipts', `t04_day-${reading.record_date}.json`), receiptFor(row));
  await writeJsonAtomic(stateFile, state);
  return { outcome: 'success', record_date: reading.record_date, value: reading.normalized_value, state };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const result = await runLive({ dataDir });
  const { state, ...summary } = result;
  console.log(JSON.stringify(summary));
  console.log('status:', JSON.stringify(state.status), 'rows:', state.daily_readings.length);
}
