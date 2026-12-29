# Obsidian AI 자동 분류 v1

`subject-v2` 자동 분류는 노트를 이동하지 않고 현재 위치의 주제 필드를 갱신하며, 비어 있는 `title`·`summary`를 노트 본문에서 옮겨 채웁니다.

### 주제 전환 준비 계약

- `subject apply --manifest <private-json> --sha256 <digest>`는 명시적으로 승인된 `subject-v2` manifest만 처리하며 분류 모델을 호출하지 않습니다. 각 항목에는 source SHA, 대상 경로, 보호·scope 판정, 링크 snapshot SHA, 인가된 backlink의 SHA가 필요합니다. 각 항목은 잠금 안에서 재검증하며 실패 시 중단합니다. 선행 이동에서 검증된 링크 치환만 다음 항목의 예상 SHA와 snapshot에 반영하며, 불일치하거나 검증된 저널이 없으면 중단합니다.
- Obsidian 링크 캐시에서 링크별 대상 identity를 기록하고 보호·scope 밖 backlink는 차단합니다. Markdown·Canvas 파일 집합과 인덱스가 불일치하거나 Canvas의 관련성 판정이 모호하면 해당 이동을 보류합니다. 파일별 cache resolve 완료 신호가 없거나 결과가 불완전·모호하면 실패합니다. 이동 후 승인 경로 치환 이외의 차이, 다른 대상으로의 재연결, 외부 편집이 감지되면 성공으로 표시하지 않습니다. 부분 실패는 transaction 및 별도 링크 저널을 보존하며 자동 역이동하지 않습니다. Obsidian/iCloud와의 경합을 없애는 원자적 잠금은 아닙니다.
- 부분 적용 후 원본 manifest를 그대로 재실행하지 않습니다. 원본 승인 digest와 각 transaction/link journal을 보존하고, 잠금 아래 실제 source·destination·backlink SHA와 링크 identity를 각 저널의 검증된 전후 상태에 대조합니다. 불일치나 pending/conflict는 해당 범위를 중단하고 외부 편집을 보존합니다. 확인된 완료 항목과 미완료 항목을 분리한 새 manifest를 다시 작성해 별도 승인·digest 고정 후 적용합니다. 단순 hash 갱신은 승인이 아닙니다.
- 비공개 `subject-manifest/<승인 digest>/<실행 ID>.jsonl`에는 각 항목의 시작·결과·transaction ID와 검증된 링크 전이가 추가 기록됩니다. 성공 항목이나 결과가 없는 시작이 남으면 같은 digest의 재실행을 차단합니다. manifest transaction의 preimage와 journal은 시간 보존 정책으로 삭제하지 않습니다. 과거 run의 transaction 참조도 보존하고 시작만 남은 불확실한 run이 있으면 모든 transaction 정리를 보류합니다. 별도 조정·승인 없이 hash를 새로 채우거나 완료 항목을 재실행하지 않습니다.
- setup과 승인된 분류는 canonical Vault 잠금 아래 필요한 주제 폴더를 만들며, 대상 경로의 review·local-only 보호 범위, 이름 충돌과 symlink를 확인합니다. 폴더 생성 전후는 비공개 `subject-directories` 저널에 남고 미완료 저널은 별도 조정 전 차단됩니다.
- 일반 `restore`는 표시 여부와 관계없이 모든 이동 transaction을 거부합니다. 안전한 비-subject 출처를 자동으로 증명하지 않으므로 transaction·link journal과 현재 보호 backlink·identity·SHA를 별도 검토해야 합니다. 일반 비이동 복구는 기존 충돌 검사를 유지합니다. 쓰기 실패 시 아직 이동하지 않았음이 확인된 내부 transaction의 rollback은 역이동 없이 가능합니다.
- `buildSubjectBases`는 대표 또는 연관 주제로 조회하는 Base 20개와 진입목차를 만들고, `stageSubjectBases`는 Vault 밖 staging 디렉터리에 새 파일로만 씁니다. 기존 Vault Base는 건드리지 않습니다. 공식 [Bases syntax](https://help.obsidian.md/bases/syntax)의 YAML·필터·열 구성을 따르지만 실제 Base query와 렌더링은 후속 공개 fixture에서 검증해야 합니다.
- 전체 manifest는 확정된 172-final, A10, 보호 공개 최종결정과 fresh inventory를 결합합니다. `public_source_only`는 공개 출처 판정이며 로컬 개인 본문 의미 검증 또는 모델 입력 승인이 아닙니다. 링크 자동 갱신 동작은 사용자 설정을 바꾸지 않고 단계 III 전 공개 fixture에서 확인합니다.

macOS에서 Obsidian vault의 공개 입력 후보를 AI로 분류하는 단일 로컬 워커입니다. 자동 분류는 본문과 경로를 변경하지 않습니다.

## 요구 사항

- macOS, Node.js 22 이상
- Obsidian 1.13.7 이상
- Obsidian 설정에서 CLI, Bases 코어 플러그인, `Automatically update internal links` 활성화
- 선택한 vault가 Obsidian에 동일한 고유 이름/경로로 등록되어 있어야 함
- OpenAI API 키
- 자동 분류는 공개 근거만 `openai` 또는 `omp` provider에 전달합니다. `local` provider는 진단 요청용입니다.

## 설치와 최초 활성화

```bash
cd "/Volumes/Samsung 3T/work/ObsidianAutomation"
npm install
npm link
obsidian-automation setup
```

`setup`은 vault를 선택하고 OpenAI 키를 macOS Keychain에 저장하며 `gpt-6.1-terra/high`, fallback 없음으로 다음 순서를 강제합니다. 인가된 공개 후보가 없다면 같은 setup에서 경로·출처·준비한 파일을 입력해 선택한 vault에 `note publish`와 같은 보호 경로로 신규 노트를 게시할 수 있습니다. 미리보기 후 설치를 취소하면 설정을 저장하거나 서비스를 활성화하지 않습니다.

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
worker --once
run-once --dry-run [vault-relative-note.md]
service install|uninstall|status [--config-root <dir>]
restore list|<transaction-id>
subject snapshot
subject stage-bases --directory <private-directory>
subject apply --manifest <private-json> --sha256 <digest>
linked-notes plan --source-uri <obsidian-uri> [--vault-root <path>] [--refresh-remote]
linked-notes apply --plan <private-plan.json> --packet <private-packet.json> [--dry-run]
note update --path <vault-relative.md> --source <canonical-url> --expected-file <full-original.md> --replacement-file <full-new.md>
note repair-frontmatter --path <vault-relative.md> --quote-field source_title --expected-sha256 <hash> [--apply]
note publish --path <vault-relative.md> --source <canonical-url> --replacement-file <full-new.md>
note publish --path <vault-relative.md> --local-only [--expected-sha256 <hash>] [--expected-config-sha256 <hash>] [--expected-vault-root <dir>] --replacement-file <full-new.md>
note update --path <vault-relative.md> --local-only --expected-file <full-original.md> --replacement-file <full-new.md>
note classify --path <vault-relative.md> --primary-topic <topic> [--secondary-topic <topic>]... [--resource-form <form|null>]
note requeue --path <vault-relative.md>
note review-retry --path <vault-relative.md> --source <canonical-url> --expected-file <full-current.md>
note search [--field key=value]... [--topic <topic>]... [--tag <tag>]... [--text <query>] [--scope inbox|notes|review|all] [--fields a,b] [--limit <n>] [--json]
lock status [--vault <path>]
lock release [--vault <path>] (--owner-token <uuid> | --owner-none) --confirm-process-stopped
```

`--config-root <dir>`를 지정하면 설정, 로그, 백업 및 transaction 상태를 해당 디렉터리에 둡니다. `service install`, `uninstall`, `status`도 해당 설정의 워커만 관리합니다. `setup`은 이 옵션을 허용하지 않습니다. vault 잠금과 Keychain은 별도로 공유됩니다. `worker --once`는 인가된 후보를 한 번 순차 처리하고 종료합니다.

`service uninstall`은 LaunchAgent만 중지·삭제합니다. vault, 설정, Keychain, 로그와 백업은 보존합니다.

## 분류 동작

- 신규 `note publish`가 만든 후보와 그 직전 파일 SHA가 일치하는 게시 직후 `note update`만 공개 입력 후보가 될 수 있습니다. 과거 노트 업데이트, 기존 버전 후보 레코드, manifest 적용·classified 표시 또는 새 파일 SHA만으로는 전송 권한이 생기지 않으며 자동 모델 호출을 보류합니다.
- 공개 근거는 GitHub API가 공개 저장소임을 확인한 README 또는 인증·쿠키 없이 직접 가져온 공개 웹페이지입니다. CSS·스크립트와 모호한 HTML은 본문·링크 표시 여부를 보증하지 못해 description 또는 sitemap으로 대체하거나 보류합니다. 닫힌 `details`의 첫 summary 밖 내용과 링크, 닫힌 dialog 및 popover는 제외하고 base URL이 있으면 링크 해석을 추측하지 않습니다. 비루트 경로는 요청 전에 사이트 루트의 표시 가능한 링크 또는 같은 origin의 sitemap으로 공개를 확인하고 robots 제한을 검사합니다. 비루트 리디렉션은 같은 origin과 같은 경로로 제한합니다. 사설 주소, 자격증명, URL 쿼리·fragment, 크기 초과와 불확실한 응답은 거부합니다.
- 익명 공개 응답과 경로 공개는 발행자의 실수로 공개된 내용이 없다는 보장이 아닙니다. CSS/스크립트와 description이 함께 없는 경우, 미등재 경로, 쿼리가 필요한 페이지, IPv6 전용 사이트 등은 보류될 수 있습니다. 로컬 본문·제목·요약·태그·연관 이름은 모델에 보내지 않습니다. 태그 제안을 켠 경우에만 사용자가 만든 태그 어휘 파일의 이름 목록을 공개 근거와 함께 보냅니다.
- 공개 분류 prompt에는 관련 노트 후보 색인을 넣지 않습니다. 본문 hash가 같더라도 frontmatter 변경은 후보의 전체 파일 SHA로 감지하며, 보호 경로·잠금·local-only 변경을 공개 전송 근거로 취급하지 않습니다.
- `approved_guarded_note`의 인가 범위는 기존 safe-input 발췌와 별도로 확인된 공개 근거뿐입니다. 현재 자동 경로는 기존 safe-input 발췌를 재전송하지 않으며, 해당 발췌에 대한 별도 실행 계약이 없는 기존 노트는 보류합니다. source SHA는 stale 검사용입니다.
- 신규 공개 후보는 모델 응답을 검증한 후 vault 잠금과 원본 검사를 거쳐 기존 위치의 네 주제 필드를 갱신합니다. `title`이나 `summary`가 없으면 본문의 첫 제목과 요약 상자(`[!abstract]`)의 핵심 문장을 로컬에서 그대로 옮기며, 근거가 없으면 비워 둡니다. 모델이 만든 요약은 저장하지 않습니다. 기존 재분류는 별도 승인 manifest의 결정만 모델 재호출 없이 적용합니다.
- 대표 주제 하나와 연관 주제 배열을 사용합니다. 연관 주제 0~2개는 권고이며 상한이 아닙니다. 불확실한 자료형태는 `null`입니다. `classification_locked`, `local_only`, 별도 scope는 보호합니다.

## 비교 태그 제안

기본은 꺼져 있습니다. `config.json`에 `"tag_suggestions": { "enabled": true }`를 넣고, 같은 폴더에 태그 어휘 `comparison-tags.yaml`을 두면 새 공개 노트의 분류가 끝난 뒤 비교 태그를 제안합니다.

```yaml
version: 1
groups:
  - name: 비교/에이전트-메모리
    features: [특성/mcp, 생태계/codex]
```

- 모델은 어휘에 있는 비교군을 최대 2개, 그 비교군에 나열된 특성만 고릅니다. 태그마다 출처 문구를 그대로 인용해야 하며, 인용이 공개 근거에 실제로 없으면 버립니다.
- 제안은 노트에 쓰지 않고 `90 검토/태그 제안.md`에 체크 목록으로 쌓습니다. 이미 `비교/` 태그가 있는 노트는 건너뜁니다.
- 항목을 체크하면 워커가 그 항목의 태그를 노트 `tags`에 합치고 목록에서 지웁니다. 노트와 목록은 한 트랜잭션으로 바뀌며 `restore`로 되돌릴 수 있습니다. 빼고 싶은 태그는 줄을 지운 뒤 체크합니다.
- 적용할 수 없는 항목은 체크를 풀고 이유를 적습니다. 분류를 기다리는 노트는 분류가 끝난 뒤 적용합니다.
- `tags suggest --path <노트> [--dry-run]`은 기존 노트의 제안을 만들고, `tags apply`는 체크한 항목을 바로 적용합니다.
- 제안에 실패해도 분류 결과는 그대로입니다. 결과는 로그의 `tag_suggestion`에 남습니다.

## 주제 체계

`config/taxonomy.yaml`의 schema version은 1, 주제 revision은 `subject-v2`입니다. 구 domain 기반 정규화 명령은 제거했습니다. 기존 tags/topics/verdict의 소유 불명 값과 사람의 summary는 임의로 삭제하거나 덮어쓰지 않습니다.

## 데이터와 복구

- 설정: `~/Library/Application Support/ObsidianAutomation/config.json`
- OpenAI 키: macOS Keychain의 `ObsidianAutomation.OpenAI`
- 백업/복구 저널: `~/Library/Application Support/ObsidianAutomation/backups`, `transactions`
- JSONL 로그: `~/Library/Application Support/ObsidianAutomation/logs`

로그에는 본문, prompt, API 키를 기록하지 않습니다. 완료된 백업과 JSONL 로그는 기본 7일 보관하며, 미완료 저널은 자동 삭제하지 않습니다.
복원 시 현재 파일과 저널을 비교해 감지된 충돌에서는 중단합니다. 이 검사는 잠금에 참여하지 않는 편집기나 동기화 쓰기와의 경합을 없애지 못합니다.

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

## 노트 자동 갱신과 게시

`arous-obsidian` 스킬은 새 노트를 `note publish`로, 기존 노트 갱신을 `note update`로 처리합니다. 게시·갱신은 같은 vault 잠금 안에서 전체 파일 기대값을 검사합니다. 현재 review 경로는 공개 입력 인가와 워커 소비 경로가 없어 `note review-retry`는 파일을 변경하지 않고 보류합니다.

```text
note update --path "10 노트/기술.md" --source https://example.com/tech --expected-file /tmp/기술-before.md --replacement-file /tmp/기술-after.md
note publish --path "00 수집함/기술-1a2b3c4d.md" --source https://example.com/tech --replacement-file /tmp/기술-new.md
note review-retry --path "90 검토/기술.md" --source https://example.com/tech --expected-file /tmp/기술-review.md
```

- `update`는 대상이 설정된 `paths.inbox`/`notes`/`review` 안에 있고, 정규화한 `source`가 정확히 한 노트와 일치하며 그 노트가 `--path`일 때만 기록합니다. 출처 비교는 URL fragment와 `utm_` 매개변수를 제외하고 다른 쿼리는 보존합니다. 서버 리디렉션은 자동으로 확인하지 않습니다. 원래 `source`, `created`, 기존 automation 소유 필드(`title`, `summary`, `domains`, `tags`, `verdict`, `related_notes`, `content_hash`, `classification_*` 등)와 그 밖의 사용자 필드는 값이 같아야 합니다. `source_title`, `source_author`, `published`, `accessed`, `diagrams`만 바뀔 수 있으며, 기존 `diagrams` 항목과 본문의 기존 임베드 대상은 사라질 수 없습니다. 전체 YAML·본문·`max_note_bytes`를 검사하고, 잠금 안에서 출처 유일성과 경로를 다시 확인합니다.
- `publish`는 `paths.inbox`에만 쓰고, 대상이 없을 때만 생성하며, 잠금 안에서 같은 `source` 노트가 없는지 다시 확인합니다. `created`가 필요하고 automation 소유 필드를 미리 채운 노트는 거부합니다. 첨부 파일 생성은 이 명령의 범위가 아니며, 기존 파일을 덮어쓰지 않는 생성 규칙을 따로 지켜야 합니다.
- 게시·갱신 결과의 `classification_input`은 `queued`, `held`, `queue_failed` 중 하나입니다. `queued`는 공개 근거 검증 전의 후보 상태일 뿐 분류 완료가 아닙니다. 기존 수동 주제 필드가 있는 노트는 자동 덮어쓰지 않습니다.
- `review-retry`는 적격성 및 기대 바이트를 확인한 뒤 `held`와 `review_retry_not_authorized`를 반환합니다. `classification_status`나 retry 횟수를 변경하지 않으며 기존 개인 본문을 공개 입력으로 승격하지 않습니다.
- `repair-frontmatter`는 기존 갱신이 거부하는 잘못된 YAML의 제한적 복구 경로입니다. 사용법과 거부 조건은 아래 **YAML frontmatter 복구**를 참고하세요.
- `--local-only` 게시와 갱신에는 `local_only: true`가 필요하며 공개 입력 후보를 생성하지 않습니다. `--local-only` 게시는 frontmatter `source`를 `source_local_only_conflict`로 거부합니다. 게시 경로는 수집함 또는 `LORE/`, 갱신 경로는 관리 폴더 또는 `LORE/`입니다. config에 `local_only_author_frontmatter: true`를 opt-in으로 설정하면 `--local-only` 게시·갱신에 한해 작성자 소유 frontmatter(`title`, `updated`, `tags`, 사용자 필드 등)의 사전 입력과 변경·추가·삭제를 허용합니다(`local_only: true`, `source`·`created` 불변, `diagrams`/임베드·BOM·크기 보호와 비-local-only 예약 필드 차단은 유지). `note classify`는 관리 폴더와 `LORE/`를 대상으로 하며 잠긴 노트를 거부하고 taxonomy에 맞는 주제 필드와 비어 있는 `title`·`summary`만 변경합니다. `--local-only` 게시·갱신은 대상 경로가 속한 설정 루트 아래를 재귀 검사해 다른 경로(동일 inode 하드링크 포함)의 완전히 동일한 원시 바이트가 있으면 잠금 안에서 `duplicate_content`로 중단합니다(다른 경로·본문·해시 비노출, 의미상 유사 중복은 탐지하지 않음). `note publish --local-only --expected-sha256 <hash>`는 replacement UTF-8 바이트의 SHA-256을 활성화 전과 잠금 안 검증 단계에서 대조하고 불일치를 `expected_sha256_mismatch`로 거부합니다. `--expected-config-sha256 <hash>`와 `--expected-vault-root <dir>`는 `config.json`의 원시 바이트 SHA-256 및 정규 `vault_path`를 활성화 전과 잠금 안에서 재검증하고 불일치를 `config_mismatch`로 거부합니다. `note evidence --expected-local-only`는 journal의 `metadata.publish_mode: "local_only"`와 같은 스냅샷 바이트의 `local_only: true`·`source` 부재를 검증합니다.
- 실패 코드에는 `stale_transaction`, `source_missing`, `source_ambiguous`, `source_moved`, `source_unverifiable`, `duplicate_source`, `destination_exists`, `duplicate_content`, `duplicate_scan_unreadable`, `duplicate_scan_unsafe`, `expected_sha256_mismatch`, `invalid_expected_sha256`, `config_mismatch`, `invalid_expected_config_sha256`, `invalid_expected_vault_root`, `source_local_only_conflict`, `local_only_mismatch`, `automation_field_removed|changed|added`, `attachment_removed`, `attachment_unverifiable`, `bom_mismatch`, `retry_not_eligible`, `invalid_path`, `symlink_not_supported`, `lock_busy`, `lock_guard_busy`, `unprotected_writer`가 있습니다. 기존 노트의 BOM과 준비한 파일의 BOM이 다르면 갱신을 거부합니다.

출처 검색은 관리 폴더 안의 심볼릭 링크를 따라가지 않고 작업을 중단합니다. YAML이 잘못된 노트는 단순한 한 줄짜리 최상위 속성에서 출처를 확실히 읽을 수 있을 때만 검색에 포함합니다. 복잡하거나 모호한 frontmatter는 `source_unverifiable`로 중단합니다. 기존 파일명은 검색할 수 있지만, 변경 대상 경로는 `resolveSafeVaultPath`의 제한을 통과해야 합니다.

### YAML frontmatter 복구

`note repair-frontmatter`는 `source_title: 문서: 부제`처럼 콜론과 공백이 들어간 단일 행의 따옴표 없는 제목을 `source_title: "문서: 부제"`로 복구합니다. 대상 vault는 현재 설정을 사용하며, 다른 설정은 공통 `--config-root` 옵션으로 선택합니다.

1. 원본 파일을 편집하지 않은 상태에서 `shasum -a 256 "<vault-root>/<vault-relative.md>"`로 전체 원시 바이트의 해시를 구합니다.
2. `obsidian-automation note repair-frontmatter --path "<vault-relative.md>" --quote-field source_title --expected-sha256 <64자리-소문자-해시>`로 미리 봅니다. JSON 결과의 `status: "dry-run"`, `field`, `before_sha256`, `after_sha256`으로 대상 필드와 전후 파일 식별값을 확인합니다. 제목·본문은 출력하지 않습니다.
3. 같은 명령에 `--apply`를 추가하면 vault 잠금 안에서 원본과 경로를 재검증하고 백업·transaction을 기록합니다. 성공 결과는 `status: "repaired"`와 `transaction_id`를 포함합니다. 원본이 달라지면 `stale_transaction`으로 중단합니다.
4. 필요하면 같은 설정으로 `obsidian-automation restore <transaction_id>`를 실행합니다. 복구 후 추가 편집이 있으면 기존 restore 보호 규칙에 따라 거부합니다.

본문·BOM·줄바꿈·다른 필드의 바이트는 보존합니다. 결과의 `classification_input: "held"`는 분류·공개 입력을 새로 등록하지 않았다는 뜻이며, 노트의 보호 필드나 공개 범위를 변경하지 않습니다. 정상 YAML, 주석이 붙은 값, 여러 행·중복 키·복합 값 등 모호한 입력은 `repair_not_applicable`, 다른 필드는 `invalid_repair_field`로 거부합니다. 잘못된 UTF-8, 설정의 `max_note_bytes` 초과, 수정 후 파서 실패도 기록 전에 중단합니다.

### 잠금 범위와 복구

모든 트랜잭션(`applyTransaction`, `restoreTransaction`, 위 세 note 명령)은 canonical vault 경로별 로컬 잠금을 잡습니다. 잠금 경로는 `<passwd 홈>/Library/Application Support/ObsidianAutomation/locks/vault-<sha256(realpath(vault))>.lock` 디렉터리이고, 그 안 `owner.json`에 `token`, `pid`, `uid`, `host`, `purpose`, `acquired_at`이 기록됩니다. `$HOME`이 아니라 passwd 항목 기준이라 LaunchAgent와 셸이 같은 잠금을 공유하며, 경로 별칭·심볼릭 링크·상대 경로는 realpath로 하나의 키가 됩니다. 잠금 루트는 테스트용 옵션이며 운영 명령은 기본값을 씁니다.

기대값 전체 파일 검사와 `validate` 콜백은 잠금 안에서, 백업 복사·저널 작성·쓰기 이전에 실행됩니다. 참여하는 트랜잭션의 쓰기와 롤백 시도는 직렬화되지만, 잠금 밖의 읽기는 중간 상태를 볼 수 있고 롤백이 실패할 수도 있습니다. 소유 프로세스가 죽어도 잠금을 자동으로 빼앗지 않습니다. 기본 60초를 기다린 뒤 `lock_busy`로 실패하고, 그때 CLI는 `lock`, `owner`, `owner_token`, `waited_ms`와 복구 명령을 함께 출력합니다. 복구는 소유 프로세스가 실제로 멈춘 것을 확인한 운영자가 정확한 토큰으로만 수행합니다.

```bash
obsidian-automation lock status [--vault <path>]
obsidian-automation lock release [--vault <path>] --owner-token <reported-token> --confirm-process-stopped
obsidian-automation lock release [--vault <path>] --owner-none --confirm-process-stopped
```

`lock status`는 잠금 경로, 존재 여부, `owner.json` 내용을 보여 줍니다. `lock release`는 `--confirm-process-stopped` 없이는 실행되지 않습니다. `--owner-token`은 `lock_busy`가 보고한 토큰과 정확히 같아야 하고, 다르면 `lock_owner_mismatch`로 아무것도 삭제하지 않습니다. `--owner-none`은 `owner.json`을 읽을 수 없는 상태(생성 직후 중단)에만 쓰며, 그 밖의 소유자가 있으면 역시 `lock_owner_mismatch`로 중단합니다. 어느 경우에도 자동 정리는 없습니다.

`lock_guard_busy`는 잠금의 생성과 해제를 직렬화하는 `.guard` 디렉터리가 남아 있을 때 발생합니다. 프로세스가 이 짧은 구간에서 종료되면 자동으로 정리하지 않습니다. 출력된 guard 경로를 지우기 전에 이 vault에 접근하는 모든 참여 워커와 CLI 프로세스가 종료됐는지 확인해야 합니다. 워커의 시작 시 백업 정리도 같은 vault 잠금을 사용하며, 잠금을 얻지 못하면 워커 시작이 실패합니다.

이 잠금은 이 저장소의 참여 트랜잭션 writer만 직렬화하며 Obsidian·플러그인·iCloud·다른 호스트 또는 비참여 writer를 막지 않습니다. `stageSubjectBases`는 Vault 밖 staging에만 생성하며 기존 Base를 변경하지 않습니다. 파일 해시 확인과 별도 rename은 파일시스템 CAS가 아닙니다.

### 워커 활성화 확인

기본 설정의 LaunchAgent 라벨은 기존 `com.obsidianautomation.worker`를 유지합니다. 다른 `--config-root`는 vault 이름과 canonical vault 경로의 hash로 별도 라벨을 사용하므로 기본 워커가 다른 vault의 쓰기를 막지 않습니다. 같은 vault에 별도 워커가 중복 설치되면 거부합니다.

잠금은 새 코드를 로드한 프로세스만 참여시킵니다. note 명령은 해당 설정의 `launchctl` 워커 pid를 읽고 `<lockRoot>/participants/<vault-hash>/<pid>.json`의 protocol 2 스탬프와 해당 프로세스의 로컬 Unix 소켓 challenge 응답을 확인합니다. 스탬프만 남은 종료 프로세스나 이전 프로토콜의 워커는 `unprotected_writer`로 거부합니다. 소켓은 같은 사용자만 접근하는 `/tmp/obsidian-automation-<uid>/` 아래에 생성됩니다. 실행 중인 워커를 재시작할 때는 진행 중인 작업이 끝나도록 정상 종료를 사용합니다. note 명령과 스킬은 서비스를 자동으로 재시작하지 않습니다. 서비스가 로드되지 않았을 때 별도로 실행 중인 구버전 프로세스는 탐지하지 못하므로 업그레이드할 때 중지해야 합니다.

이 게이트는 게시·갱신과 review-retry에 적용됩니다. `note classify`, `subject apply`, `linked-notes apply`, `restore`는 같은 잠금에 참여하지만 워커 스탬프를 확인하지 않습니다.

## 테스트

```bash
npm test
```

테스트는 임시 vault, 가짜 Obsidian CLI와 로컬 HTTP 서버를 사용하므로 실제 vault나 LaunchAgent를 변경하지 않습니다.
