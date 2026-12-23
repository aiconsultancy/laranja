# First preview evidence

The dashboard baseline uses commit `24ba6b7f46c1b1018cefd43bc5edec63b8bf81f9`. Both dashboard captures render an empty preview list with no runner or production state. The candidate enables repository import for the signed-in publisher.

The success page is a new surface. It uses a synthetic receipt for `aiconsultancy/laranja` and `examples/welcome`, with revision `d7a93c6b21` repeated four times, expiry `1797776100000` and a preview key of 32 `a` characters. The change ID is `welcome`, the version is `1`, and the artefact and proposal digests are 64 `b` and `c` characters respectively.

All captures use Chromium headless shell, the light theme, 100% zoom and one device pixel per CSS pixel. The viewports are 390 × 900 and 1280 × 900 CSS pixels. To reproduce them, render `dashboard([])` at the baseline, `dashboard([], undefined, undefined, undefined, { canImport: true, sources: new Map() })` at the candidate, and `importSuccess` with a synthetic receipt. Open the response HTML in Chromium at the specified sizes and compose the cards with `scripts/capn.sh`.
