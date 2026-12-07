# 원화 환율 일별 모니터 (ALEPH 과제 4)

- **주 지표(제출용 추적 값)**: 원/달러 `KRW/USD` — 일별 기록·`t04_day` 영수증·전일 대비 채점 대상
- **참고 통화**: 원/엔 `KRW/JPY`, 원/위안 `KRW/CNY`, 원/유로 `KRW/EUR` — 같은 원천·같은 저장·실패 규칙, `data/extras.json`에 따로 저장하고 영수증은 만들지 않음

유럽중앙은행(ECB) 기준환율로 계산한 **원화 환율**을 하루 한 번 조회해 저장하고, 전날 기록과 비교하는 공개 정보판입니다. 원천이 응답하지 않으면 마지막 정상값을 지우지 않고 **오래된 값(stale)** 으로 표시합니다.

- 결과물: https://wjdtkdgns0926-create.github.io/daily-rate-board/
- 원천: [Frankfurter](https://frankfurter.dev) `https://api.frankfurter.dev/v1/latest?base=USD&symbols=KRW` (비밀키·계정 불필요)

## 구조

| 경로 | 역할 |
|---|---|
| `core.js` | 정규화·일별 저장(upsert)·오류 분류·전일 대비 계산. 실제 조회와 합성 재생이 **같은 함수**를 씀 |
| `scripts/fetch-live.mjs` | GitHub Actions 서버에서 실제 원천 조회 → `data/` 저장 |
| `.github/workflows/fetch-live.yml` | 실제 조회 실행 (`trigger/` 변경 시). 2일 기록 확보 후 매일 예약 실행은 끔 |
| `data/state.json` | 일별 기록과 현재 상태 (`fresh/none` 또는 `stale/오류코드`) |
| `data/raw/날짜.json` | 그 날짜 원/달러 원본 응답 |
| `data/extras.json`, `data/raw/extras/` | 참고 통화 상태·일별 기록과 원본 응답 |
| `data/receipts/t04_day-날짜.json` | 그 날짜의 `t04_day` 영수증 (서버 기록 시각 + 출처 URL·원천 관측 시각·값·단위) |
| `fixtures/` | 과제 공개 합성 fixture 9개 (패키지 해시 확인 완료) |
| `tests/run-tests.mjs` | fixture 재생 기대값 + 합성 시계로 실제 조회 경로 검사 |

## 보존된 실제 기록 (원/달러)

| 기록 날짜 (KST) | 값 | 단위 | 원천 관측 시각 | 서버 조회 시각 |
|---|---|---|---|---|
| 2026-12-07 | 1319.85 | KRW/USD | 2026-12-04T13:10:00.000Z | 2026-12-07T07:55:13.611Z |
| 2026-12-08 | 1312.32 | KRW/USD | 2026-12-07T13:10:00.000Z | 2026-12-07T23:38:15.066Z |

어제 대비: 1312.32 − 1319.85 = **−7.53 KRW/USD** (감소)

## 저장 규칙

- 기록 날짜는 조회 시각을 **Asia/Seoul** 로 바꾼 날짜입니다. 같은 `signal_id + record_date` 는 새 행 없이 갱신하고, 다음 날짜는 새 행을 만듭니다.
- 실패(timeout·auth·rate_limit·offline·schema_error)는 저장된 행과 마지막 정상값을 건드리지 않고 상태만 `stale / 오류코드` 로 바꿉니다.
- 전일 대비 = 오늘 저장값 − 직전 날짜 저장값 (두 값 중 긴 소수 자릿수에 맞춰 반올림).
- 출처 시각: 원천은 기준일만 주므로, ECB가 기준율을 정하는 매 영업일 14:10 CET(중부유럽 시간)를 그 날짜의 관측 시각으로 씁니다.
- 제출용 실제 기록은 서로 다른 날짜 2건이므로, 2건이 찬 뒤에는 새 날짜 행을 만들지 않습니다.

## 검사 실행

```
node tests/run-tests.mjs
```
