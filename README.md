# Obsidian AI 자동 분류 v1

macOS에서 Obsidian vault의 `00 수집함` 노트를 AI로 분류하고 `10 노트`로 이동하는 단일 로컬 워커입니다. 본문과 첫 H1은 수정하지 않으며, 이동은 Obsidian CLI를 거쳐 내부 링크를 갱신합니다.

## 요구 사항

- macOS, Node.js 22 이상
- Obsidian 1.13.7 이상
- Obsidian 설정에서 CLI, Bases 코어 플러그인, `Automatically update internal links` 활성화
- 선택한 vault가 Obsidian에 동일한 고유 이름/경로로 등록되어 있어야 함
- OpenAI API 키
- fallback 또는 `local_only` 처리에 사용할 OpenAI 호환 로컬 서버

기본 로컬 endpoint는 `http://127.0.0.1:1234/v1`입니다. `local_only` 유출을 막기 위해 로컬 provider는 loopback 주소와 redirect 없는 응답만 허용합니다. 로컬 서버와 모델 설치는 이 프로젝트가 수행하지 않습니다.

## 설치와 최초 활성화

```bash
cd "/Volumes/Samsung 3T/work/ObsidianAutomation"
npm install
npm link
obsidian-automation setup
```

`setup`은 vault/provider/모델을 선택하고 OpenAI 키를 macOS Keychain에 저장한 뒤 다음 순서를 강제합니다.

1. `doctor`
2. 선택한 수집함 노트 한 개의 dry-run
3. 사용자 승인
4. LaunchAgent 설치

실제 vault를 바꾸기 전에 다음 명령으로 다시 확인할 수 있습니다.

```bash
obsidian-automation doctor
obsidian-automation run-once --dry-run "00 수집함/샘플.md"
```

## 명령

```text
setup
doctor
run-once --dry-run [vault-relative-note.md]
service install|uninstall|status
restore list|<transaction-id>
```

`service uninstall`은 LaunchAgent만 중지·삭제합니다. vault, 설정, Keychain, 로그와 백업은 보존합니다.

## 분류 동작

- `00 수집함`의 Markdown과 이미 관리 중인 `10 노트`를 감시합니다.
- 파일이 2초 동안 안정된 후 하나씩 처리하며, 15분 스캔이 누락 이벤트와 재시도를 복구합니다.
- 본문 SHA-256이 바뀐 경우에만 재분류합니다. AI 응답 대기 중 본문이 바뀌면 결과를 폐기합니다.
- 분류 폴더는 `10 노트`를 제외하고 분야부터 최대 2단계까지만 생성합니다.
- 기존 분야는 신뢰도 0.60, 새 분야/폴더는 0.80부터 자동 적용합니다.
- 낮은 신뢰도와 검증 오류는 `90 검토`로 이동합니다. provider 실패는 두 번 재시도하고 세 번째에 Review로 이동합니다.
- `classification_locked: true` 노트는 분류와 관계 갱신을 모두 건너뜁니다.
- `local_only: true` 또는 `local_only_folders` 아래 노트는 OpenAI로 전송하지 않습니다.
- 로컬 전용 정책은 이동 후 `local_only: true`로 유지되며, 수정할 수 없는 로컬 전용 오류 노트는 `90 검토/로컬 전용`에 둡니다.

Review 노트에서:

- `classification_status: approved` — 수정한 제목/분야/제안 폴더로 이동한 뒤 자동 잠금
- `classification_status: retry` — 오류 횟수를 초기화하고 AI 분류 재실행

## 데이터와 복구

- 설정: `~/Library/Application Support/ObsidianAutomation/config.json`
- OpenAI 키: macOS Keychain의 `ObsidianAutomation.OpenAI`
- 백업/복구 저널: `~/Library/Application Support/ObsidianAutomation/backups`, `transactions`
- JSONL 로그: `~/Library/Application Support/ObsidianAutomation/logs`

로그에는 본문, prompt, API 키를 기록하지 않습니다. 완료된 백업과 JSONL 로그는 기본 7일 보관하며, 미완료 저널은 자동 삭제하지 않습니다.
복원할 파일이 이후 수정되었거나 이동 결과가 예상과 다르면 복원을 중단하여 최신 사용자 편집을 덮어쓰지 않습니다.

```bash
obsidian-automation restore list
obsidian-automation restore <transaction-id>
```

## 테스트

```bash
npm test
```

테스트는 임시 vault, 가짜 Obsidian CLI와 로컬 HTTP 서버를 사용하므로 실제 vault나 LaunchAgent를 변경하지 않습니다.
