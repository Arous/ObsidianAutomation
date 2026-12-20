@/Users/hyunhankim/.codex/RTK.md

## 프로젝트 메모리 조사 문서

이 작업 공간에서 진행한 ai-memory 기반 프로젝트 기억, 자동 지식 갱신, 관련 Obsidian 연동 조사의 문서 원본은 https://github.com/Arous/hivemind/wiki 이다.

이 주제의 조사·결정·구현·검증 결과가 바뀌면 작업 완료 전에 해당 Wiki 페이지와 Research-Log도 갱신한다. 최신 문서와 기존 편집을 먼저 확인하고, 확정 결정·제안·실행 검증을 구분한다. 게시가 불가능하면 미반영 변경과 사유를 보고한다.

위 주제와 무관한 일반 노트 분류 작업에는 Wiki 갱신을 요구하지 않는다. 공개 Wiki에 비공개 원문과 로컬 절대경로를 넣지 않는다. 전체 유지 규칙은 https://github.com/Arous/hivemind/blob/master/AGENTS.md 를 따른다.

## CI 빌링 차단 시 로컬 검증 폴백

GitHub Actions CI가 결제·지출 한도 초과 등으로 사용할 수 없거나 0단계에서 실패(`ci_infra_billing_blocked`)하는 경우, 머지 전에 반드시 다음 로컬 검증을 모두 수행한다.

- 전체 테스트: `npm test`
- 공백·충돌 마커 점검: `git diff --check`
- 관련 읽기 전용 드라이런: `synapse fusion --json` (해당 시 `synapse fusion audit --json` 포함)

빌링으로 차단된 CI를 기다리며 반복 폴링하거나, CI 실패를 이유로 로컬 검증을 생략해서는 안 된다.
