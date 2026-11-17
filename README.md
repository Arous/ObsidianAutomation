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
taxonomy audit [--domain <name>]
taxonomy normalize --dry-run [--domain <name>]
taxonomy apply [--domain <name>]
taxonomy consolidate [--dry-run] [--extra-drops <file>]
metadata repair --dry-run [--domain <name>] [--external-preview]
linked-notes plan --source-uri <obsidian-uri> [--vault-root <path>] [--refresh-remote]
linked-notes apply --plan <private-plan.json> --packet <private-packet.json> [--dry-run]
note search [--field key=value]... [--topic <topic>]... [--tag <tag>]... [--text <query>] [--scope inbox|notes|review|all] [--fields a,b] [--limit <n>] [--json]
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

## 분류 체계 정규화

분야·태그·주제와 별칭은 `config/taxonomy.yaml`에서 함께 관리합니다. 태그·주제 캐노니컬은 영어 kebab-case(단수)이며 한국어·과거 변형은 별칭으로 라우팅됩니다. 분야는 3종, 태그는 4개 범주에서 총 6개·범주당 2개, 주제는 최대 8개로 검증하며 프롬프트도 같은 registry를 사용합니다. 도입 판정은 전용 `verdict` 속성(adopted|trial|hold|avoid, 선택)으로 기록하며 태그 예산을 쓰지 않는다. 새 후보는 노트에 쓰지 않고 `taxonomy-candidates.json`에 기록하며, 서로 다른 노트 2개 이상에서 나온 후보만 검토 대상으로 표시합니다.

`taxonomy normalize`과 `metadata repair`는 dry-run 전용입니다. 결과는 `reports/tag-migration/<timestamp>/`에 본문 없는 Markdown·JSON으로 생성됩니다. `--external-preview`는 registry에 명시한 로컬 전용 복구 노트만 OpenAI로 보내며 vault를 수정하지 않습니다.

`taxonomy apply`는 같은 계획을 다시 계산해 `10 노트`의 노트들을 하나의 트랜잭션으로 정규화합니다.

`taxonomy consolidate`는 `10 노트`와 `90 검토`를 함께 정규화합니다. 캐노니컬은 영어 kebab-case(단수)이며 한국어 값은 별칭으로 라우팅됩니다. 폴더 도메인과 `primary_domain`이 어긋난 노트는 frontmatter의 유효한 `primary_domain`을 신뢰해 분야 필드를 정렬합니다(폴더 이동은 별도 트랜잭션). 도메인을 판단할 수 없는 검토 노트는 `domain_unknown`으로 건너뜁니다. `--extra-drops <file>`로 검토를 마친 1회성 값 목록(YAML 배열)을 드롭합니다. 검토된 폴더 도메인 없이는 적용을 거부하며, dry-run은 파일을 쓰지 않습니다. 각 파일은 기록 전 해시로 검증되고 `backups/`에 백업되며, 하나라도 어긋나면 전체가 롤백됩니다. `obsidian-automation restore <transaction-id>`로 되돌릴 수 있습니다. `classification_locked: true` 노트는 건너뜁니다. 도입 판정은 전용 `verdict` 속성(adopted|trial|hold|avoid, 선택)으로 기록되며 `scripts/plan-verdicts.mjs`(LLM 산정, `--from-plan`으로 저장된 계획 재적용), `scripts/align-folders.mjs`(폴더↔분야 정렬), `scripts/refresh-bases.mjs`(Bases에 판정 속성 반영)로 관리합니다.

## 데이터와 복구

- 설정: `~/Library/Application Support/ObsidianAutomation/config.json`
- OpenAI 키: macOS Keychain의 `ObsidianAutomation.OpenAI`
- 백업/복구 저널: `~/Library/Application Support/ObsidianAutomation/backups`, `transactions`
- JSONL 로그: `~/Library/Application Support/ObsidianAutomation/logs`
- taxonomy 후보: `~/Library/Application Support/ObsidianAutomation/taxonomy-candidates.json`

로그에는 본문, prompt, API 키를 기록하지 않습니다. 완료된 백업과 JSONL 로그는 기본 7일 보관하며, 미완료 저널은 자동 삭제하지 않습니다.
복원할 파일이 이후 수정되었거나 이동 결과가 예상과 다르면 복원을 중단하여 최신 사용자 편집을 덮어쓰지 않습니다.

```bash
obsidian-automation restore list
obsidian-automation restore <transaction-id>
```

## 링크 노트의 근거 기반 갱신

`linked-note-refresh`는 원본에 추가한 링크를 실제로 방문하고, 이미지·연결 노트·본문을 읽어 분류별 파생 노트와 다이어그램을 갱신하는 **사용자 호출형 에이전트 스킬**입니다. CLI의 `plan`/`apply`는 안전한 계획·쓰기만 담당하며 자체적으로 웹을 읽거나 AI를 호출하지 않습니다. 기존 분류 워커, 기본 vault, Obsidian 등록 설정과 스케줄은 바꾸지 않습니다.

에이전트에서 다음처럼 실행합니다. 첫 실행은 원본 vault의 정확한 경로가 필요하며, 이후에는 비공개 binding을 재사용합니다.

```text
/linked-note-refresh "obsidian://open?vault=<vault>&file=<source-note>"
/linked-note-refresh "obsidian://open?vault=<vault>&file=<source-note>" --refresh-remote
```

- 일반 재실행: 새 URL은 실제 방문, 바뀐 로컬 파일은 다시 읽기, 변경된 주석은 재분석합니다. 동일 입력은 fetch·분석·vault 쓰기 없이 `unchanged`입니다.
- `--refresh-remote`: 원격 본문 변경도 확인하려고 기존 URL을 다시 방문합니다.
- 로그인·삭제·본문 일부만 접근한 링크는 근거 범위와 한계를 기록합니다. 제목이나 HTTP 200 응답만으로 전체 원문을 읽었다고 표시하지 않습니다.
- 결과는 원본 파일명 기반의 고정 `… - 분석/` 아래에만 쓰며, 기존 생성 영역 밖의 `내 메모`를 보존합니다. 생성 영역을 사용자가 수정했거나 같은 경로에 다른 파일이 있으면 덮어쓰지 않습니다.
- Markdown, 자체 포함 HTML, SVG를 지원하며 실제로 렌더링·검증한 PNG는 바이너리 `contentPath`로 전달합니다. 출처 점검 노트와 접근 상태 집계도 함께 갱신합니다.
- evidence·manifest·백업·저널은 `~/Library/Application Support/ObsidianAutomation/linked-refresh/`의 vault/원본별 비공개 폴더에 저장합니다. 일반 `restore` 명령은 기본 분류 vault용이므로 이 별도 저널에 사용하지 않습니다.

버전 관리되는 스킬은 [`skills/linked-note-refresh/SKILL.md`](skills/linked-note-refresh/SKILL.md), packet 계약은 [`PACKET.md`](skills/linked-note-refresh/PACKET.md)에 있습니다. 스킬 디렉터리를 사용하는 에이전트의 skill 경로에 symlink로 연결해 설치합니다. `ln -s`를 사용하고 기존 경로를 강제로 덮어쓰지 않습니다.

```text
rtk ln -s <repository>/skills/linked-note-refresh ~/.agents/skills/linked-note-refresh
rtk ln -s ~/.agents/skills/linked-note-refresh ~/.omp/agent/skills/linked-note-refresh
rtk ln -s ~/.agents/skills/linked-note-refresh ~/.codex/skills/linked-note-refresh
```

직접 계획과 적용 내용을 점검할 때:

```text
rtk node bin/obsidian-automation.js linked-notes plan --source-uri <uri> --vault-root <exact-vault-root>
rtk node bin/obsidian-automation.js linked-notes apply --plan <plan.json> --packet <packet.json> --dry-run
rtk node bin/obsidian-automation.js linked-notes apply --plan <plan.json> --packet <packet.json>
```

`plan`에서 출력한 실제 ID/hash를 써야 합니다. 원본·연결 파일·대상 파일이 계획 이후 바뀌면 `stale_plan`으로 중단하므로 다시 계획합니다. 미완료 적용은 비공개 pending manifest와 실제 출력 hash가 모두 일치할 때만 복구합니다. 에이전트의 전체 방문·분석 과정 없이 CLI만 실행한 결과를 분석 완료로 취급하지 않습니다.

## 테스트

```bash
npm test
```

테스트는 임시 vault, 가짜 Obsidian CLI와 로컬 HTTP 서버를 사용하므로 실제 vault나 LaunchAgent를 변경하지 않습니다.
