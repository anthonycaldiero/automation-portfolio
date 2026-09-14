# self-healing-monitor

Keep unattended jobs alive by checking **outcomes, not liveness**. A job can be "running" and doing nothing, or writing an error to a fresh log every minute — the expensive failures are the ones that *look* fine. Each service defines a `check()` that inspects a real side effect (a file produced that isn't an error dump, a URL serving the *right* content, a counter advancing). Only a failed outcome triggers a restart + alert.

- `Monitor.sweep(services)` — one pass; call on an interval / cron / launchd.
- Post-restart **grace window** so a just-restarted job isn't flapped.
- A `check()` that throws is itself a failure — never crashes the loop.
- Building blocks included: `freshFileProducingOutput()` (fresh AND not a failure tail), `urlServesContent()` (2xx AND contains expected content = the right build shipped).

Zero dependencies, Node 18+.
