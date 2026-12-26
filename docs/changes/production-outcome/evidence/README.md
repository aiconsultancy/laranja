# Production outcome evidence

The production overview at `b8bf577acb6ce15f17111159736333206c4c074b` had no manual outcome page. Each card shows one state of the new page. Playwright captured Chromium in light mode at 100% zoom with one device pixel per CSS pixel. The mobile viewport is 390 × 1080 and the desktop viewport is 1280 × 900.

Reproduce the journey with the signed C-24 fixture from `tests/outcome-studio-fixture.ts` through the gateway on loopback. Use a release uploaded at 12:00 UTC on 20 December 2026 and a window from 12:00 UTC on 21 December to 12:00 UTC on 23 December. Open **Production outcome** from Change previews as the synthetic owner. Enter 52% with the observation time at the window end. The phone capture shows the form before submission. Submit it, then accept the shortfall with the reason “Keep the two-point improvement while we review where participants stopped.” The desktop capture shows the pinned outcome and its audit after acceptance. Compose the captures with `scripts/capn.sh`.

The browser exercise sent both forms through the real gateway routes against the synthetic store. `tests/outcome-dashboard.test.ts` also checks the pinned read after rollback, both permission gates, cross-origin rejection and release-pointer preservation.
