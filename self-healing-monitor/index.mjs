/**
 * self-healing-monitor — keep unattended jobs alive by checking OUTCOMES, not liveness.
 *
 * The trap that makes "monitored" systems fail silently: you check that a process is running, or that a log
 * file changed recently, and call it healthy. But a job can be running and doing nothing, or writing an error
 * to its log every minute (fresh log, zero output). The expensive failures are the ones that LOOK fine.
 *
 * This monitor asks each service the only question that matters — *did the work actually happen?* — and only
 * if the answer is no does it restart the job and alert. Each service defines its own `check()` that inspects
 * a real side effect (a row written, a file produced, an endpoint returning the expected content, a counter
 * advancing), returning { ok, detail }. Liveness is the fallback, never the whole test.
 *
 * No dependencies. Node 18+. Wire `restart` and `alert` to your process manager / pager of choice.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';

const run = promisify(execFile);

/**
 * @typedef {Object} Service
 * @property {string} id
 * @property {() => Promise<{ok:boolean, detail?:string}>} check   // MUST verify an outcome, not just liveness
 * @property {() => Promise<void>} [restart]                       // how to bring it back
 * @property {number} [graceMs]                                    // ignore failures for this long after a restart
 */

export class Monitor {
  /** @param {{alert?: (msg:string)=>Promise<void>|void}} [opts] */
  constructor(opts = {}) {
    this.alert = opts.alert ?? ((m) => console.error('[ALERT]', m));
    this.lastRestart = new Map();
  }

  /** Check one service; restart + alert if its outcome check fails (respecting the post-restart grace window). */
  async tick(/** @type {Service} */ svc) {
    const grace = svc.graceMs ?? 60_000;
    const since = Date.now() - (this.lastRestart.get(svc.id) ?? 0);
    if (since < grace) return { id: svc.id, status: 'grace' };

    let result;
    try {
      result = await svc.check();
    } catch (err) {
      // A check that THROWS is itself a failure signal — but never let it crash the monitor loop.
      result = { ok: false, detail: `check threw: ${String(err && err.message).slice(0, 120)}` };
    }

    if (result.ok) return { id: svc.id, status: 'healthy', detail: result.detail };

    await this.alert(`${svc.id} unhealthy: ${result.detail ?? 'outcome check failed'}`);
    if (svc.restart) {
      try {
        await svc.restart();
        this.lastRestart.set(svc.id, Date.now());
        return { id: svc.id, status: 'restarted', detail: result.detail };
      } catch (err) {
        await this.alert(`${svc.id} restart FAILED: ${String(err && err.message).slice(0, 120)}`);
      }
    }
    return { id: svc.id, status: 'down', detail: result.detail };
  }

  /** Run one pass over all services. Call on an interval (setInterval / cron / launchd). */
  async sweep(/** @type {Service[]} */ services) {
    return Promise.all(services.map((s) => this.tick(s)));
  }
}

// --- Outcome-check building blocks (compose these into a service's check()) --------------------------------

/** Healthy only if `file` was modified within maxAgeMs AND its tail does NOT match a failure signature. */
export async function freshFileProducingOutput(file, maxAgeMs, failureRe = /error|exception|traceback|failed/i) {
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs > maxAgeMs) return { ok: false, detail: `${file} stale (${Math.round((Date.now() - st.mtimeMs) / 1000)}s)` };
    const tail = (await fs.readFile(file, 'utf8')).split('\n').slice(-25).join('\n');
    if (failureRe.test(tail)) return { ok: false, detail: `${file} fresh but last lines look like a failure` };
    return { ok: true, detail: `${file} fresh + clean` };
  } catch (err) {
    return { ok: false, detail: `${file}: ${String(err && err.message)}` };
  }
}

/** Healthy only if the URL responds 2xx AND the body contains `mustContain` (proves the RIGHT thing shipped). */
export async function urlServesContent(url, mustContain, { timeoutMs = 8000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, detail: `${url} → HTTP ${res.status}` };
    const body = await res.text();
    return body.includes(mustContain)
      ? { ok: true, detail: `${url} serves expected content` }
      : { ok: false, detail: `${url} 200 but missing "${mustContain}" — wrong content deployed` };
  } catch (err) {
    return { ok: false, detail: `${url}: ${String(err && err.message)}` };
  } finally {
    clearTimeout(t);
  }
}

// --- Example -----------------------------------------------------------------
// const monitor = new Monitor({ alert: (m) => sendToPager(m) });
// const services = [
//   {
//     id: 'nightly-report',
//     graceMs: 120_000,
//     // OUTCOME: a fresh report file that isn't an error dump — not just "the cron ran".
//     check: () => freshFileProducingOutput('/var/reports/latest.json', 26 * 3600_000),
//     restart: () => run('launchctl', ['kickstart', '-k', 'gui/501/com.nightly-report']),
//   },
//   {
//     id: 'marketing-site',
//     // OUTCOME: the live site serves the current build, not a stale/blank one.
//     check: () => urlServesContent('https://example.com/', '<title>Acme'),
//   },
// ];
// setInterval(() => monitor.sweep(services).then((r) => console.table(r)), 5 * 60_000);
