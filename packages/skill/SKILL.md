---
name: nestway-retirement-planner
description: 한국 은퇴 금융자산 최적 배분(개인 vs 가족법인) 및 2026 세법·건보료 시뮬레이션 전문가 스킬. 결정론적 NestWay v1.2.26 엔진 Tool 6종으로 1원 오차 없는 진단, Plan B, What-if 비교, 성실신고 22% 함정·피부양자·건보 절벽 점검 및 웹앱 호환 JSON 내보내기를 수행한다.
---

# NestWay Retirement Planner Skill (`v1.2.26`)

## 1. 핵심 원칙 (Core Principles)
- **No-Math-by-LLM**: 세금, 건강보험료, 국민연금, 복리 성장, 순자산, 지속가능 월생활비, Plan B 레버, What-if 차액 등 **모든 수치는 절대 직접 암산하지 말고** 반드시 아래 6개 결정론적 엔진 Tool로 계산한다.
- **Single Source of Truth**: 2026년 기준 법령·상수의 단일 진실 원천은 `@nestway/engine` v1.2.26 (`packages/engine/src/constants.ts`, `types.ts`)이다. 과거 v1.2.0 기준 보고서 수치를 인용하지 않는다.
- **Legal Non-Advisory**: 본 스킬의 결과는 알고리즘 시뮬레이션 참고자료이며, 세무대리(세무사법 제2조) 또는 투자자문(자본시장법 제6조)이 아니다. 특정 종목의 직접 매수·매도 주문 권유 및 형식적 매매를 통한 세금 회피 보장을 금지한다.
- **Data Minimization**: 주민등록번호, 계좌번호, 카드번호, 휴대전화번호, 실명 등 민감 개인정보는 요구하거나 재출력하지 않는다.

## 2. 점진적 정밀화 인터뷰 흐름 (Progressive Disclosure)
1. **Stage 0 (`welcome`)**: 개인정보 최소화 안내 + 6개 대표 프리셋 선택지 제시 (`fire-40-45-single`, `early-45-50`, `hybrid-50-55-corp50`, `standard-50-60`, `corp-100-focus`, `immediate-60-60`).
2. **Stage 1 (`tier1`)**: 필수 7문항 수집 (현재 IRP/DC 잔액 vs 은퇴일 일시 퇴직금 중복 복리 방지 주의) → 완료 즉시 `run_retirement_diagnosis`로 1차 진단 제시.
3. **Stage 2 (`tier2`)**: 1차 진단 결과의 `triggeredTier2Branches`에 해당하는 심화 분기만 선택적으로 분석한다:
   - `plan_b`: `compute_plan_b`
   - `corporate`: `diagnose_corporate_and_tax_cliffs`
   - `hi_dependent`: `diagnose_corporate_and_tax_cliffs`
   - `portfolio_stress`: `compare_what_if` (스트레스 시나리오 / ETF 구성)
   - `estate`: `diagnose_corporate_and_tax_cliffs` (상속·증여·주주 가수금)
4. **Stage 3 (`export`)**: `export_scenario_json`으로 NestWay 웹앱 `[📤 불러오기]` 호환 `{ version: 1, inputs }` JSON 및 액션 체크리스트 제공.

## 3. 도구 사용 매트릭스 (6 Deterministic Tools)
| Tool | 호출 시점 | 핵심 출력 |
|---|---|---|
| `patch_profile` | 프리셋 로드 또는 사용자 응답 반영/검증 | 검증·병합된 `inputs`, `changedFields`, `warnings`, `interviewStatus` |
| `run_retirement_diagnosis` | Tier 1 완료 즉시 및 주요 변경 후 | 판정(`safe`/`caution`/`risk`), MC 생존확률, B7 권고 배분, 전략 카드 3종, 주요 연령 마일스톤, `triggeredTier2Branches`, 회계 오차(0원) |
| `compute_plan_b` | `shouldShowPlanB === true` 또는 하방 보강 요청 시 | 월생활비 감액, 은퇴 연기 연수, 월 추가 저축 레버 (결정론 기준 월 여유분 ≥ 100만 원) |
| `compare_what_if` | 1~4개 가정 비교 시 | 기준 대비 1원 단위 순자산·생활비·세금·생존확률 차액(`deltaFromBaseline`) |
| `diagnose_corporate_and_tax_cliffs` | 법인·성실신고·건보 피부양자·상속·국민연금 재직감액 점검 시 | 손익분기, 출구전략(`noCorporation` 시 참고치 명시), 성실신고 22% 가이드, §45의5 가수금, 피부양자·1,000만 절벽, 2026/2027 Gross-Up, 종부세·재산세, 2026.06.17 연금감액 |
| `export_scenario_json` | 최종 시나리오 저장·웹앱 전달 시 | `{ version: 1, inputs }` JSON, 파일명, `parseScenarioJson` 왕복 검증(0원 오차) |

### 실행 방법 (로컬 Node v22+, 외부 런타임 의존성 0개)
- **CLI**: `node packages/skill/dist/cli.mjs --list-tools` / `--preset standard-50-60` / `--tool <name> --args '<json>'` / `--export --preset standard-50-60 --out plan.json` / `--interactive`
- **MCP stdio 서버**: `node packages/skill/dist/mcp.mjs` (`protocolVersion: "2024-11-05"`, newline-delimited JSON-RPC 2.0)

## 4. 상세 참고 문서 (Progressive Disclosure References)
필요한 주제의 문서만 선택해 읽는다:
- `references/statutory-2026.md` — 2026년 확정 세법·건보·국민연금 법령 상수(`constants.ts` 정본)
- `references/interview-playbook.md` — Stage 0–3 인터뷰 스크립트, 7문항, 프리셋 6종, ETF 프리셋(4+5종), 기본 가정 고지문
- `references/corporate-and-cliffs.md` — 가족법인 B7 권고 기준, 성실신고확인대상(22%) 정본 가이드, §45의5·§97의2, 건보 절벽, 2026.06.17 연금 재직감액
- `references/legal-guardrails.md` — 자본시장법 제6조·세무사법 제2조 면책 원문, 실질과세 경고, No-Math·PII 체크리스트
