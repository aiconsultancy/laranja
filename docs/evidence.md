# Pull request and issue evidence

Use one set of evidence for the PR and its linked issue. Start with the outcome a reviewer can check. For a CLI or backend change with no visual difference, write **No UI change** under Screenshots, then give the checks, observed results and relevant run links under Verification. Include failure and recovery results where applicable.

## Capture a visual change

1. Before editing, choose a synthetic fixture and a repeatable route to the relevant state. Record the base commit, viewport, theme, zoom and fixture. If using the [Subspace evidence helper](https://github.com/aiconsultancy/subspace/blob/0033352f46229f5a6ea7c49d8b0b4b053df52e64/agent-skills/skills/subspace-evidence/SKILL.md), run its `doctor --capture web` preflight first. Otherwise check the browser and run `bash scripts/capn.sh --help`. The wrapper requires Bash, curl, a SHA-256 tool and uv. It downloads [Subspace Capn](https://github.com/aiconsultancy/subspace/tree/0033352f46229f5a6ea7c49d8b0b4b053df52e64/tools/capn) and two Inter fonts at a pinned revision, checks their hashes and runs the upstream script with its pinned Pillow dependency. Keep the revision and hashes together when upgrading.
2. Capture the base and candidate in the same state and dimensions. Cover narrow and wide layouts when responsive behaviour changes. For a new surface with no meaningful baseline, explain why and use one panel. Review the raw files as well as the card. Recapture with synthetic data if any real names, keys, private URLs, browser chrome or unrelated content appear.
3. Save the PNGs and a spec under `docs/changes/<slug>/evidence/`. The following example uses two equal-sized phone captures. Image paths are relative to the spec. Use a new output name when regenerating. Review the card at its actual PR width.

```json
{
  "title": "Resume an application on a phone",
  "layout": "side-by-side",
  "panels": [{ "image": "before.png" }, { "image": "after.png" }]
}
```

```sh
dir=docs/changes/resume/evidence
bash scripts/capn.sh "$dir/review.json" "$dir/review.png"
```

4. Commit the spec, source PNGs and card before final review. In the PR body embed each card and link both originals. Replace placeholders with the actual repository, full commit SHA containing the images and paths. Keep restricted evidence in its authorised repository and tracker. Never expose private evidence in an OSS PR.

```md
![Resume on a phone](https://github.com/OWNER/REPO/blob/SHA/docs/changes/resume/evidence/review.png?raw=true)
[Before](https://github.com/OWNER/REPO/blob/SHA/docs/changes/resume/evidence/before.png) · [After](https://github.com/OWNER/REPO/blob/SHA/docs/changes/resume/evidence/after.png)
```

## Record the result in Subspace

For work tracked in Subspace, record **one Evidence entry per issue and PR** before completing the issue. People contributing without Subspace access can supply the PR evidence alone. The maintainer handling the issue records it. Use the same cards shown in the PR, its canonical URL, current full head SHA, checks, results and any limitations. For nonvisual work omit images. Never substitute comments or generic attachments.

With the Subspace MCP tools, call `subspace_whoami` and follow the tracker skill's attribution rules. List existing entries with `subspace_list_issue_evidence`, matching the exact PR URL across pages. Use `subspace_add_issue_evidence` once or `subspace_update_issue_evidence` with the existing ID and current version. Use evidence-specific image uploads. Re-read before retrying an ambiguous write. If the head moves, refresh this entry and update stale captures and PR links. Verify the saved SHA, checks and images.

Alternatively, use the installed Subspace helper on Node 22 or later. Set `HELPER` to its path. Prepare a checks file outside the checkout with the tracker attribution and results. Submit the full current set on each update, since omitted images are removed.

```sh
node "$HELPER" add --issue "$ISSUE" --pr "$(gh pr view --json url -q .url)" \
  --commit "$(gh pr view --json headRefOid -q .headRefOid)" \
  --title "Resume on a phone" --note-file "$CHECKS" --image "$dir/review.png"
node "$HELPER" list --issue "$ISSUE"
```
