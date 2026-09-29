# Packet contract — version 1

Read the private plan JSON emitted by `linked-notes plan`. All IDs and input hashes come from that plan; line numbers are locations, never identity. Write a private JSON packet beside the plan, not in the repository.

```json
{
  "schemaVersion": 1,
  "planId": "COPY_PLAN_ID",
  "basisDigest": "COPY_PLAN_BASIS_DIGEST",
  "evidence": [
    {
      "id": "COPY_RESOURCE_ID",
      "inputHash": "COPY_RESOURCE_INPUT_HASH",
      "status": "read",
      "accessedAt": "2026-09-29T12:00:00.000Z",
      "requestedUrl": "https://example.com/article",
      "finalUrl": "https://example.com/article",
      "attempts": [
        {"url": "https://example.com/article", "method": "read", "outcome": "Article text retrieved"}
      ],
      "content": "Actual retrieved substantive text, not a title or inferred summary.",
      "citations": [{"id": "q1", "text": "Actual retrieved substantive text"}],
      "reason": ""
    }
  ],
  "analyses": [
    {
      "id": "COPY_RESOURCE_ID",
      "inputHash": "COPY_RESOURCE_INPUT_HASH",
      "title": "Content-derived title",
      "categoryIds": ["validation"],
      "summary": "Analysis grounded in the captured evidence.",
      "findings": [{"text": "A source-supported finding.", "citationIds": ["q1"]}],
      "application": "An explicitly identified practical interpretation.",
      "limitations": "Revenue claims are the author's claim, not independently verified."
    }
  ],
  "categories": [{"id": "validation", "label": "수요 검증"}],
  "outputs": [
    {"path": "00 종합 분석.md", "kind": "markdown", "content": "# 종합 분석\n\nActual synthesis.\n"},
    {"path": "diagrams/overview.svg", "kind": "svg", "content": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\"><text x=\"5\" y=\"50\">Actual diagram</text></svg>"},
    {"path": "diagrams/overview.html", "kind": "html", "content": "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\"><title>Overview</title></head><body><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\"><text x=\"5\" y=\"50\">Actual diagram</text></svg></body></html>"}
  ]
}
```

The example describes shape only. Final packets contain actual retrieved evidence and authored notes/visuals, never example data.

## Evidence

Supply exactly one record for every ID in `plan.needsVisit`. Additional evidence is allowed only for active IDs. Remote records need `requestedUrl` matching the planned URL, `finalUrl` (null if unknown), and nonempty `attempts`; record the original wrapper/share visit as well as destination attempts. Methods: `read`, `browser`, `image`, `local`. Outcomes are actual observed results, not guessed HTTP statuses.

Statuses: `read`, `partial`, `blocked`, `unreadable`, `missing`, `ambiguous`. `read`/`partial` need substantive `content` and citations. Other statuses need a reason, empty content and no findings; never treat an access-denied page as article content. Image evidence is a faithful transcription/description from viewing the actual image, with citation regions/text. Local prose/Markdown can cite exact source passages. `accessedAt` is the real access time. The helper computes the content digest itself.

`partial` means some actual source content was read, not that a title or preview was inferred into a full post. State exactly what was unavailable in `reason` and analysis limitations. Preserve author's claims as claims. If a refreshed resource becomes blocked, its old successful evidence remains in private history; current notes must mark it unavailable rather than repeat it as current.

## Analysis and categories

Supply exactly one analysis for each `plan.needsAnalysis` ID, or more active IDs when revising synthesis. `inputHash` must match that resource in the plan. Reuse `plan.previous.resources[id].evidence` for unchanged resources. Findings cite IDs present in that resource's evidence. A blocked resource gets a title/summary explaining unavailable content, no categories and an empty findings array. Every analysis has title, summary, application and limitations strings. Category IDs are stable ASCII `[a-z0-9-]+`; labels are Korean. Keep all previous category IDs, even when temporarily empty, so targets remain stable.

## Outputs and ownership

Paths are relative to the plan's fixed derivative directory. Allowed kinds: `markdown` (`.md`), `svg` (`.svg`), `html` (`.html`), and verified optional `png` (`.png`). Every changed refresh supplies the complete previous target set plus any new targets; omission never deletes a prior note. At least one Markdown, one SVG and one self-contained HTML companion are required. Recompute diagrams from merged active analyses; cached old diagrams are not substitutes for updating their data. The packet's `basisDigest` binds this output set to the plan.

For any output, use exactly one of `content` (UTF-8 string) or `contentPath` (file within the packet directory, e.g. `drafts/diagrams/overview.png`). The helper resolves symlinks and rejects files outside that private directory. `kind: "png"` with a `.png` path reads and hashes exact binary bytes; include PNG only after real rendering/visual verification. Text assets also support `contentPath`. The JSON packet and asset draft tree therefore share one private parent.

When merged substantive evidence or analysis changes, every byte-identical previously generated Markdown block, SVG, HTML or PNG needs a nonempty `unchangedReason` on its output record explaining its explicit re-evaluation (for example, a navigation diagram whose categories did not change). Initial outputs and actually changed bytes need no reason. The helper computes a merged `analysisDigest`, binds every output record to it, and rejects accidental static resubmission with `unchanged_output_reason_required`. Access timestamps and visit-attempt bookkeeping alone do not change this digest. The auto-generated coverage note is exempt.

The helper adds ownership and generation markers, an automatically computed coverage note `99 출처 점검.md`, and user-editable sections outside generated blocks. Do not submit that reserved coverage path, ownership markers, frontmatter, or user annotations in Markdown output. Write just generated Markdown content. SVG/HTML must be self-contained: inline style/SVG/data images, no executable scripts, event handlers, frames, external styles/fonts/images or network-loading references. Normal external citation anchors are allowed. HTML companions can be linked from Markdown; SVGs use vault-relative Obsidian embeds.

Existing unrelated targets cause `target_collision`; edited generated content/assets cause `generated_content_modified`. Never remove their ownership markers or copy files around to bypass these errors. Text outside the generated Markdown block is preserved byte-for-byte. A source/local/output change after planning causes `stale_plan`: replan, retain valid evidence only if its input hash still matches, regenerate the packet and retry.

## Commands

`linked-notes apply --plan <plan.json> --packet <packet.json> --dry-run` validates all evidence/ownership/concurrency and reports proposed writes without changing vault or manifest. Without `--dry-run`, it applies journaled writes and checkpoints private state. Only the full skill performs retrieval and analysis; the helper never claims to have visited a URL itself.
