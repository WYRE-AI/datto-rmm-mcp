import { afterEach, describe, it, expect, vi } from "vitest";
import {
  AuditPacer,
  sharedAuditPacer,
  siteHardware,
  siteHardwareConfig,
  DEFAULT_BUDGET_MS,
  DEFAULT_PAGE_SIZE,
  MAX_BUDGET_MS,
  MAX_PAGE_SIZE,
  MIN_BUDGET_MS,
} from "../site-hardware.js";
import { DattoIpBlockedError, DattoRateLimitedError, rateLimitDetails, resetRateLimitState } from "../rate-limit.js";
import { hiddenUdfKeys, redactToolResult, HIDDEN } from "../udf-redact.js";

function devices(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    uid: `uid-${i}`,
    hostname: `HOST-${String(n - i).padStart(3, "0")}`, // reverse order, so sorting is visible
    deviceType: { category: "Laptop" },
    online: i % 2 === 0,
  }));
}

function audit(uid: string) {
  return {
    systemInfo: { manufacturer: "HP", model: `Model ${uid}` },
    bios: { serialNumber: `SN-${uid}` },
  };
}

function clock() {
  let t = 0;
  return {
    pacer: new AuditPacer(),
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe("siteHardware online status", () => {
  it("reads online, or isOnline when a device record only carries that", async () => {
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => [
          { uid: "uid-a", hostname: "A", online: false },
          { uid: "uid-b", hostname: "B", isOnline: true },
          { uid: "uid-c", hostname: "C" },
        ],
        audit: async (u) => audit(u),
        ...clock(),
      },
      {}
    );
    expect(r.devices.map((d) => d.online)).toEqual([false, true, undefined]);
  });
});

describe("siteHardware ordering, shared pacing and deadline", () => {
  it("breaks hostname ties by device UID, whatever order the list arrives in", async () => {
    const a = { uid: "uid-a", hostname: "PC" };
    const b = { uid: "uid-b", hostname: "pc" };
    const page = async (list: unknown[], offset: number) =>
      (await siteHardware("s", { listDevices: async () => list, audit: async (u) => audit(u), ...clock() }, { offset, max: 1 }))
        .devices[0].deviceUid;
    expect([await page([a, b], 0), await page([b, a], 1)]).toEqual(["uid-a", "uid-b"]);
    expect([await page([b, a], 0), await page([a, b], 1)]).toEqual(["uid-a", "uid-b"]);
  });

  it("spaces audits across concurrent calls that share a pacer", async () => {
    let t = 0;
    const starts: number[] = [];
    const pacer = new AuditPacer();
    const deps = {
      listDevices: async () => devices(4),
      audit: async (u: string, beforeSend: () => Promise<void>) => (await beforeSend(), starts.push(t), audit(u)),
      now: () => t,
      sleep: async (ms: number) => {
        const target = t + ms;
        await Promise.resolve();
        t = Math.max(t, target);
      },
      pacer,
    };
    await Promise.all([siteHardware("s1", deps, { gapMs: 300 }), siteHardware("s2", deps, { gapMs: 300 })]);
    expect(starts).toHaveLength(8);
    const sorted = [...starts].sort((x, y) => x - y);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(300);
  });

  it("returns the rows read so far when an audit is still pending at the deadline", async () => {
    let calls = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: (u) => (calls++ === 0 ? Promise.resolve(audit(u)) : new Promise(() => {})),
        pacer: new AuditPacer(),
      },
      { gapMs: 0, budgetMs: 50 }
    );
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
    expect(r.notes?.join(" ")).toMatch(/waiting for an audit/);
  });

  it("stops a concurrent call's queued audits when another call gets a 429", async () => {
    let t = 0;
    let calls = 0;
    const pacer = new AuditPacer();
    const deps = {
      listDevices: async () => devices(4),
      audit: async (u: string) => {
        if (++calls === 2) throw new DattoRateLimitedError("/v2/audit/device", 20);
        return audit(u);
      },
      now: () => t,
      sleep: async (ms: number) => {
        const target = t + ms;
        await new Promise((r) => setTimeout(r, 0)); // a real wait: other calls finish handling their responses
        t = Math.max(t, target);
      },
      pacer,
    };
    const [a, b] = await Promise.all([siteHardware("s1", deps, { gapMs: 300 }), siteHardware("s2", deps, { gapMs: 300 })]);
    expect(calls).toBe(2); // nothing is sent after the 429
    expect(a.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
    expect(b.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
    // A new call during the backoff sends nothing either.
    const later = await siteHardware("s3", deps, { gapMs: 300 });
    expect(calls).toBe(2);
    expect(later.returned).toBe(0);
    expect(later.rateLimited?.message).toMatch(/Try again in [0-9]+ s/);
  });

  it("aborts the device listing when it outlasts the budget, so no more pages are requested", async () => {
    let signal: AbortSignal | undefined;
    await expect(
      siteHardware(
        "s",
        {
          listDevices: (s) => ((signal = s), new Promise(() => {})),
          audit: async (u) => audit(u),
          pacer: new AuditPacer(),
        },
        { budgetMs: 50 }
      )
    ).rejects.toThrow(/did not finish within/);
    expect(signal?.aborted).toBe(true);
  });

  it("records a 429 from an audit that answers after the deadline", async () => {
    const pacer = new AuditPacer();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = siteHardware(
      "s",
      {
        listDevices: async () => devices(2),
        audit: () =>
          new Promise((_, reject) => setTimeout(() => reject(new DattoRateLimitedError("/v2/audit/device", 20)), 100)),
        pacer,
      },
      { gapMs: 0, budgetMs: 50 }
    );
    // Nothing was read before the deadline: no progress, so it fails instead of returning 0 rows.
    await expect(call).rejects.toThrow(/made no progress/);
    log.mockRestore();
    expect(pacer.backoffSeconds(Date.now())).toBe(0); // not yet answered
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pacer.backoffSeconds(Date.now())).toBeGreaterThan(0);
  });

  it("does not list the devices while another call's backoff is running", async () => {
    const pacer = new AuditPacer();
    pacer.backOff(Date.now() + 20_000);
    let listed = 0;
    const r = await siteHardware(
      "s",
      { listDevices: async () => (listed++, devices(2)), audit: async (u) => audit(u), pacer },
      { offset: 3 }
    );
    expect(listed).toBe(0);
    expect(r.returned).toBe(0);
    expect(r.nextOffset).toBe(3);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("aborts a listing in progress when another call records a rate limit", async () => {
    const pacer = new AuditPacer();
    let signal: AbortSignal | undefined;
    let audits = 0;
    setTimeout(() => pacer.backOff(Date.now() + 20_000), 10);
    const r = await siteHardware(
      "s",
      {
        // Pages keep coming until the signal is aborted; then the partial list is returned.
        listDevices: (s) =>
          ((signal = s), new Promise((resolve) => s.addEventListener("abort", () => resolve(devices(1))))),
        audit: async (u) => (audits++, audit(u)),
        pacer,
      },
      { budgetMs: 5_000 }
    );
    expect(signal?.aborted).toBe(true);
    expect(audits).toBe(0);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("records a 429 on the device listing, so other calls back off too", async () => {
    const pacer = new AuditPacer();
    await expect(
      siteHardware(
        "s",
        { listDevices: async () => Promise.reject(new DattoRateLimitedError("/v2/site/devices", 20)), audit: async (u) => audit(u), pacer },
        {}
      )
    ).rejects.toThrow(/HTTP 429/);
    expect(pacer.backoffSeconds(Date.now())).toBeGreaterThan(0);
  });

  it("rechecks the deadline after the pacing wait, so an overrun wait sends nothing", async () => {
    let t = 0;
    let calls = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u, beforeSend) => (await beforeSend(), calls++, audit(u)),
        now: () => t,
        sleep: async (ms: number) => {
          t += ms + 2_000; // the timer fires late
        },
        pacer: new AuditPacer(),
      },
      { gapMs: 500, budgetMs: 2_000 }
    );
    expect(calls).toBe(1);
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
  });

  it("never treats a listing cut short by a rate limit as the whole site, even after the backoff ends", async () => {
    let t = 0;
    const pacer = new AuditPacer();
    let audits = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => {
          pacer.backOff(t + 1_000); // another call is rate-limited mid-listing: the listing is aborted
          t += 5_000; // the in-flight page answers after that backoff has ended
          return devices(1); // only the devices read before the abort
        },
        audit: async (u) => (audits++, audit(u)),
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
        },
        pacer,
      },
      { offset: 0, budgetMs: 60_000 }
    );
    expect(audits).toBe(0);
    expect(r.returned).toBe(0);
    expect(r.nextOffset).toBe(0);
    expect(r.rateLimited?.message).toMatch(/interrupted the device listing/);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("backs off the shared pacer for a rate limit reported by any tool, but not for a presumed block", () => {
    sharedAuditPacer.reset();
    resetRateLimitState();
    rateLimitDetails(new DattoIpBlockedError("/v2/device/x/patches", 300, true));
    expect(sharedAuditPacer.backoffSeconds(Date.now())).toBe(0);
    rateLimitDetails(new DattoRateLimitedError("/v2/device/x/patches", 20));
    expect(sharedAuditPacer.backoffSeconds(Date.now())).toBeGreaterThan(15);
    sharedAuditPacer.reset();
    resetRateLimitState();
  });

  it("paces device-list pages and audits together on the shared pacer", async () => {
    let t = 0;
    const starts: number[] = [];
    const pacer = new AuditPacer();
    const deps = {
      listDevices: async (_signal: AbortSignal, beforeSend: () => Promise<void>) => {
        for (let page = 0; page < 3; page++) {
          await beforeSend();
          starts.push(t);
        }
        return devices(2);
      },
      audit: async (u: string, beforeSend: () => Promise<void>) => (await beforeSend(), starts.push(t), audit(u)),
      now: () => t,
      sleep: async (ms: number) => {
        const target = t + ms;
        await new Promise((r) => setTimeout(r, 0));
        t = Math.max(t, target);
      },
      pacer,
    };
    await Promise.all([siteHardware("s1", deps, { gapMs: 300 }), siteHardware("s2", deps, { gapMs: 300 })]);
    expect(starts).toHaveLength(10); // 2 x (3 pages + 2 audits)
    const sorted = [...starts].sort((x, y) => x - y);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(300);
  });

  it("takes no listing slot that cannot be used within the budget, so it cannot hold up other calls", async () => {
    const pacer = new AuditPacer();
    pacer.reserve(0, 5_000); // other calls hold the next 5 s of slots
    let requests = 0;
    await expect(
      siteHardware(
        "s",
        {
          listDevices: async (signal, beforeSend) => {
            await beforeSend();
            if (signal.aborted) return [];
            requests++;
            return devices(1);
          },
          audit: async (u) => audit(u),
          ...clock(),
          pacer,
        },
        { budgetMs: 1_000 }
      )
    ).rejects.toThrow(/did not finish within the 1 s time budget/);
    expect(requests).toBe(0);
    expect(pacer.waitFor(0)).toBe(5_000); // no slot was added
  });

  it("requests no further listing page when a pacing wait overruns the budget", async () => {
    let t = 0;
    let requests = 0;
    await expect(
      siteHardware(
        "s",
        {
          listDevices: async (signal, beforeSend) => {
            for (let page = 0; page < 3; page++) {
              await beforeSend(); // throws once the budget is spent
              if (signal.aborted) break;
              requests++;
            }
            return devices(3);
          },
          audit: async (u) => audit(u),
          now: () => t,
          sleep: async (ms: number) => {
            t += ms + 2_000; // the timer fires late
          },
          pacer: new AuditPacer(),
        },
        { gapMs: 300, budgetMs: 1_000 }
      )
    ).rejects.toThrow(/did not finish within the 1 s time budget/);
    expect(requests).toBe(1);
  });

  it("sends no audit when a backoff starts while it is authenticating", async () => {
    const pacer = new AuditPacer();
    let sent = 0;
    let calls = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u, beforeSend) => {
          await Promise.resolve(); // authenticating
          if (++calls === 2) pacer.backOff(Date.now() + 20_000); // another tool reports a 429
          await beforeSend();
          sent++;
          return audit(u);
        },
        pacer,
      },
      { gapMs: 0 }
    );
    expect(sent).toBe(1);
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("fails instead of returning 0 rows at the same offset when no audit fits in the budget", async () => {
    let t = 0;
    let sent = 0;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = siteHardware(
      "s",
      {
        listDevices: async () => devices(2),
        audit: async (u, beforeSend) => {
          await Promise.resolve();
          t += 5_000; // a slow token request, after the call started
          await beforeSend();
          sent++;
          return audit(u);
        },
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
        },
        pacer: new AuditPacer(),
      },
      { gapMs: 0, budgetMs: 2_000 }
    );
    await expect(call).rejects.toThrow(/made no progress.*DATTO_SITE_HARDWARE_BUDGET_MS/);
    expect(sent).toBe(0);
    // Logged, so the host's logs show it happened.
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/datto_site_hardware made no progress: site s, offset 0, 2 devices listed/));
    log.mockRestore();
  });

  it("still returns the rows read and nextOffset when the budget runs out after some progress", async () => {
    let t = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u, beforeSend) => {
          await beforeSend();
          t += 1_500; // each audit is slow
          return audit(u);
        },
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
        },
        pacer: new AuditPacer(),
      },
      { gapMs: 0, budgetMs: 2_000 }
    );
    expect(r.returned).toBeGreaterThan(0);
    expect(r.nextOffset).toBe(r.returned);
  });

  it("sends no listing page when a backoff starts while it is authenticating", async () => {
    const pacer = new AuditPacer();
    let pagesSent = 0;
    let audits = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async (_signal, beforeSend) => {
          await Promise.resolve(); // authenticating
          pacer.backOff(Date.now() + 20_000); // reported during authentication
          await beforeSend();
          pagesSent++;
          return devices(1);
        },
        audit: async (u) => (audits++, audit(u)),
        pacer,
      },
      {}
    );
    expect(pagesSent).toBe(0);
    expect(audits).toBe(0);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("does not start any audit when listing the devices outlasts the budget", async () => {
    let calls = 0;
    await expect(
      siteHardware(
        "s",
        { listDevices: () => new Promise(() => {}), audit: async (u) => (calls++, audit(u)), pacer: new AuditPacer() },
        { budgetMs: 50 }
      )
    ).rejects.toThrow(/did not finish within the 1 s time budget/);
    expect(calls).toBe(0);
  });
});

/**
 * Virtual time shared by concurrent calls: `sleep` registers a timer and `drive` runs the
 * timers in order, letting every pending promise settle before advancing the clock.
 */
function virtualTime() {
  let t = 0;
  const timers: { at: number; resolve: () => void }[] = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => timers.push({ at: t + ms, resolve }));
  async function drive<T>(work: Promise<T>): Promise<T> {
    let done = false;
    work.then(
      () => (done = true),
      () => (done = true)
    );
    while (!done) {
      await new Promise((r) => setTimeout(r, 0));
      if (done) break;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) continue;
      t = Math.max(t, next.at);
      next.resolve();
    }
    return work;
  }
  return { now: () => t, sleep, drive };
}

describe("siteHardware request spacing, presumed blocks, device classes and list changes", () => {
  afterEach(() => {
    // A confirmed rate limit also reaches the process-wide pacer and cooldown.
    sharedAuditPacer.reset();
    resetRateLimitState();
  });

  it("spaces requests when they are sent, so a slow token cannot land next to another call's request", async () => {
    const vt = virtualTime();
    const pacer = new AuditPacer();
    const sends: number[] = [];
    // Call A's token request takes 310 ms; call B has a cached token.
    const slowToken = {
      listDevices: async () => [{ uid: "a-1", hostname: "A1" }],
      audit: async (u: string, beforeSend: () => Promise<void>) => {
        await vt.sleep(310);
        await beforeSend();
        sends.push(vt.now());
        return audit(u);
      },
      now: vt.now,
      sleep: vt.sleep,
      pacer,
    };
    const cachedToken = {
      listDevices: async () => [
        { uid: "b-1", hostname: "B1" },
        { uid: "b-2", hostname: "B2" },
      ],
      audit: async (u: string, beforeSend: () => Promise<void>) => {
        await beforeSend();
        sends.push(vt.now());
        return audit(u);
      },
      now: vt.now,
      sleep: vt.sleep,
      pacer,
    };
    const [a, b] = await vt.drive(
      Promise.all([
        siteHardware("sa", slowToken, { gapMs: 300, budgetMs: 10_000 }),
        siteHardware("sb", cachedToken, { gapMs: 300, budgetMs: 10_000 }),
      ])
    );
    expect(a.returned + b.returned).toBe(3);
    const sorted = [...sends].sort((x, y) => x - y);
    expect(sorted).toHaveLength(3);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(300);
  });

  it("takes a fresh slot for a re-send, such as the retry after a 401", async () => {
    const c = clock();
    const sends: number[] = [];
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(1),
        audit: async (u, beforeSend) => {
          await beforeSend();
          sends.push(c.now()); // answered 401
          await beforeSend();
          sends.push(c.now()); // the one retry
          return audit(u);
        },
        ...c,
      },
      { gapMs: 300, budgetMs: 10_000 }
    );
    expect(r.returned).toBe(1);
    expect(sends[1] - sends[0]).toBeGreaterThanOrEqual(300);
  });

  it("checks without taking a slot before a token request, and stops one after a backoff", async () => {
    const c = clock();
    let waitAfterAuthCheck = -1;
    let tokenRequests = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(2),
        audit: async (u, beforeSend) => {
          await beforeSend("auth");
          waitAfterAuthCheck = c.pacer.waitFor(c.now());
          await beforeSend();
          // A 401 answers after another call has started a backoff: no new token is requested.
          c.pacer.backOff(c.now() + 20_000);
          await beforeSend("auth");
          tokenRequests++;
          return audit(u);
        },
        ...c,
      },
      { gapMs: 300, budgetMs: 10_000 }
    );
    expect(waitAfterAuthCheck).toBe(0); // the auth check reserved no slot
    expect(tokenRequests).toBe(0);
    expect(r.returned).toBe(0);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("stops on a presumed IP block without backing off other calls, but backs off for a confirmed one", async () => {
    resetRateLimitState();
    const pc = clock();
    const presumedPacer = new AuditPacer();
    const presumed = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async () => {
          throw new DattoIpBlockedError("/v2/audit/device/x", 300, true);
        },
        ...pc,
        pacer: presumedPacer,
      }
    );
    expect(presumed.rateLimited?.retryAfterSeconds).toBe(300);
    expect(presumed.nextOffset).toBe(0);
    expect(presumedPacer.backoffSeconds(pc.now())).toBe(0);

    const cc = clock();
    const confirmedPacer = new AuditPacer();
    await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async () => {
          throw new DattoIpBlockedError("/v2/audit/device/x");
        },
        ...cc,
        pacer: confirmedPacer,
      }
    );
    expect(confirmedPacer.backoffSeconds(cc.now())).toBeGreaterThan(0);
  });

  it("does not back off other calls for a presumed block that answers after the deadline", async () => {
    resetRateLimitState();
    const pacer = new AuditPacer();
    let auditStarted = false;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // No audit answers in time: the call fails as "no progress" (see that test).
    await siteHardware(
      "s",
      {
        listDevices: async () => devices(2),
        audit: () => {
          auditStarted = true;
          return new Promise((_, reject) => setTimeout(() => reject(new DattoIpBlockedError("/v2/audit/device/x", 300, true)), 100));
        },
        pacer,
      },
      { gapMs: 0, budgetMs: 50 }
    ).catch((e) => expect(String(e)).toMatch(/made no progress/));
    log.mockRestore();
    // The audit was sent, so the late presumed 403 below really is observed (and ignored).
    expect(auditStarted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pacer.backoffSeconds(Date.now())).toBe(0);
  });

  it("returns the rate-limit result as soon as a backoff interrupts a pending listing page", async () => {
    const pacer = new AuditPacer();
    let rejectPage: ((e: unknown) => void) | undefined;
    // The page request ignores the abort signal and stays pending.
    const page = new Promise<unknown[]>((_, reject) => (rejectPage = reject));
    setTimeout(() => pacer.backOff(Date.now() + 20_000), 10);
    const started = Date.now();
    const r = await siteHardware("s", { listDevices: () => page, audit: async (u) => audit(u), pacer }, { budgetMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.returned).toBe(0);
    expect(r.nextOffset).toBe(0);
    expect(r.rateLimited?.message).toMatch(/interrupted the device listing/);
    // The backoff may come from a 403 IP block, so no status is claimed for it.
    expect(r.rateLimited?.message).not.toMatch(/HTTP 4\d\d/);
    expect(r.notes?.join(" ")).not.toMatch(/HTTP 4\d\d/);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
    // The page's own late 429 is still recorded.
    rejectPage?.(new DattoRateLimitedError("/v2/site/s/devices", 60));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pacer.backoffSeconds(Date.now())).toBeGreaterThan(30);
  });

  it("returns the rows read and the wait as soon as a backoff interrupts a pending audit", async () => {
    const pacer = new AuditPacer();
    let rejectAudit: ((e: unknown) => void) | undefined;
    let audits = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u) => {
          audits += 1;
          if (audits === 1) return audit(u);
          // The second audit ignores everything and stays pending.
          setTimeout(() => pacer.backOff(Date.now() + 20_000), 10);
          return new Promise((_, reject) => (rejectAudit = reject));
        },
        pacer,
      },
      { gapMs: 0, budgetMs: 5_000 }
    );
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
    expect(r.rateLimited?.retryAfterSeconds).toBeGreaterThan(0);
    expect(r.rateLimited?.message).toMatch(/while an audit was pending/);
    expect(r.rateLimited?.message).not.toMatch(/HTTP 4\d\d/);
    expect(audits).toBe(2);
    // The pending audit's own late 429 is still recorded.
    rejectAudit?.(new DattoRateLimitedError("/v2/audit/device/x", 60));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pacer.backoffSeconds(Date.now())).toBeGreaterThan(30);
  });

  it("reports an audit's own 429 rather than the backoff it records", async () => {
    const pacer = new AuditPacer();
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(2),
        audit: async () => {
          throw new DattoRateLimitedError("/v2/audit/device/x", 42);
        },
        pacer,
      },
      { gapMs: 0, budgetMs: 5_000 }
    );
    expect(r.rateLimited?.retryAfterSeconds).toBe(42);
    expect(r.rateLimited?.message).toMatch(/HTTP 429/);
  });

  it("keeps a timed-out scan closed to an abandoned audit, even if the clock moves backwards", async () => {
    let t = 0;
    let permit: ((stage?: "auth") => Promise<void>) | undefined;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // No audit answers in time: the call fails as "no progress" (see that test).
    await siteHardware(
      "s",
      {
        listDevices: async () => devices(1),
        audit: async (_u, beforeSend) => {
          permit = beforeSend;
          await beforeSend();
          return new Promise(() => {}); // never answers
        },
        pacer: new AuditPacer(),
        now: () => t,
        sleep: async () => {},
      },
      { gapMs: 0, budgetMs: 50 }
    ).catch((e) => expect(String(e)).toMatch(/made no progress/));
    log.mockRestore();
    expect(permit).toBeDefined();
    t = -10_000; // the clock jumps back, so the budget would look unspent again
    // A late 401 retry of the abandoned audit asks for an auth permit: refused.
    await expect(permit!("auth")).rejects.toMatchObject({ reason: "deadline" });
    await expect(permit!()).rejects.toMatchObject({ reason: "deadline" });
  });

  it("reads printers and ESXi hosts through their own audit routes and fields", async () => {
    const classes: (string | undefined)[] = [];
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => [
          { uid: "p", hostname: "A-PRINTER", deviceClass: "printer" },
          { uid: "e", hostname: "B-ESXI", deviceClass: "esxihost" },
          { uid: "d", hostname: "C-PC", deviceClass: "device" },
        ],
        audit: async (u, _beforeSend, deviceClass) => {
          classes.push(deviceClass);
          if (deviceClass === "printer") {
            return { systemInfo: { manufacturer: "Brother", model: "HL-1" }, snmpInfo: { snmpSerial: "PSN" } };
          }
          if (deviceClass === "esxihost") {
            return { systemInfo: { manufacturer: "Dell Inc.", model: "PowerEdge", serviceTag: "TAG1" } };
          }
          return audit(u);
        },
        ...clock(),
      }
    );
    expect(classes).toEqual(["printer", "esxihost", "device"]);
    expect(r.devices.map(({ deviceClass, manufacturer, model, serialNumber }) => ({ deviceClass, manufacturer, model, serialNumber }))).toEqual([
      { deviceClass: "printer", manufacturer: "Brother", model: "HL-1", serialNumber: "PSN" },
      { deviceClass: "esxihost", manufacturer: "Dell Inc.", model: "PowerEdge", serialNumber: "TAG1" },
      { deviceClass: "device", manufacturer: "HP", model: "Model d", serialNumber: "SN-d" },
    ]);
  });

  it("refuses a continuation whose device list has changed, and continues one that has not", async () => {
    const c = clock();
    let list = [
      { uid: "a", hostname: "A" },
      { uid: "b", hostname: "B" },
      { uid: "c", hostname: "C" },
    ];
    let audits = 0;
    const deps = { listDevices: async () => list, audit: async (u: string) => (audits++, audit(u)), ...c };
    const first = await siteHardware("s", deps, { max: 1 });
    expect(first.devices.map((d) => d.deviceUid)).toEqual(["a"]);
    expect(first.nextOffset).toBe(1);
    expect(first.listVersion).toMatch(/^[\w-]{16}$/);

    // Unchanged list (in any order): the continuation goes on from B.
    list = [...list].reverse();
    const same = await siteHardware("s", deps, { offset: first.nextOffset, max: 1, listVersion: first.listVersion });
    expect(same.devices.map((d) => d.deviceUid)).toEqual(["b"]);
    expect(same.listChanged).toBeUndefined();

    // A is moved out of the site: offset 1 would now skip B, so nothing is read.
    list = list.filter((d) => d.uid !== "a");
    audits = 0;
    const changed = await siteHardware("s", deps, { offset: first.nextOffset, max: 1, listVersion: first.listVersion });
    expect(audits).toBe(0);
    expect(changed.returned).toBe(0);
    expect(changed.nextOffset).toBeUndefined();
    expect(changed.listChanged?.message).toMatch(/changed.*Start again with offset 0/);
    // The caller's listVersion is never copied into the message.
    expect(changed.listChanged?.message).not.toContain(String(first.listVersion).slice(0, 8));
    expect(changed.listVersion).not.toBe(first.listVersion);

    // A rename that moves a device to another position is a change too.
    list = [
      { uid: "a", hostname: "A" },
      { uid: "b", hostname: "B" },
      { uid: "c", hostname: "C" },
    ];
    const before = await siteHardware("s", deps, { max: 1 });
    list = [
      { uid: "a", hostname: "Z" },
      { uid: "b", hostname: "B" },
      { uid: "c", hostname: "C" },
    ];
    const renamed = await siteHardware("s", deps, { offset: 1, max: 1, listVersion: before.listVersion });
    expect(renamed.listChanged).toBeDefined();
  });
});

describe("siteHardware", () => {
  it("returns manufacturer, model and serial, sorted by hostname", async () => {
    const c = clock();
    const r = await siteHardware("site-1", { listDevices: async () => devices(3), audit: async (u) => audit(u), ...c });
    expect(r.totalDevices).toBe(3);
    expect(r.devices.map((d) => d.hostname)).toEqual(["HOST-001", "HOST-002", "HOST-003"]);
    expect(r.devices[0]).toMatchObject({ manufacturer: "HP", model: "Model uid-2", serialNumber: "SN-uid-2", deviceType: "Laptop" });
    expect(r.nextOffset).toBeUndefined();
  });

  it("pages with max and offset", async () => {
    const c = clock();
    const deps = { listDevices: async () => devices(5), audit: async (u: string) => audit(u), ...c };
    const first = await siteHardware("s", deps, { max: 2 });
    expect(first.returned).toBe(2);
    expect(first.nextOffset).toBe(2);
    const second = await siteHardware("s", deps, { offset: first.nextOffset, max: 10 });
    expect(second.devices.map((d) => d.hostname)).toEqual(["HOST-003", "HOST-004", "HOST-005"]);
    expect(second.nextOffset).toBeUndefined();
  });

  it("caps max at the default page size", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(DEFAULT_PAGE_SIZE + 20), audit: async (u) => audit(u), ...c },
      { max: 1000, budgetMs: 1e9 }
    );
    expect(r.returned).toBe(DEFAULT_PAGE_SIZE);
    expect(r.nextOffset).toBe(DEFAULT_PAGE_SIZE);
  });

  it("caps max at a configured page size, and lowers the default max to it", async () => {
    const c = clock();
    const deps = { listDevices: async () => devices(30), audit: async (u: string) => audit(u), ...c };
    expect((await siteHardware("s", deps, { max: 1000, pageSize: 10, budgetMs: 1e9 })).returned).toBe(10);
    expect((await siteHardware("s", deps, { pageSize: 5, budgetMs: 1e9 })).returned).toBe(5);
    // A page size above what Datto allows is clamped.
    const big = await siteHardware(
      "s",
      { listDevices: async () => devices(MAX_PAGE_SIZE + 5), audit: async (u) => audit(u), ...c },
      { max: 1000, pageSize: 10_000, budgetMs: 1e9 }
    );
    expect(big.returned).toBe(MAX_PAGE_SIZE);
  });

  it("paces the audits and stops at the time budget with nextOffset", async () => {
    const c = clock();
    let calls = 0;
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(10), audit: async (u, beforeSend) => (await beforeSend(), calls++, audit(u)), ...c },
      { gapMs: 500, budgetMs: 2000 }
    );
    expect(calls).toBe(4); // t=0, 500, 1000, 1500; the next would pass 2000
    expect(r.nextOffset).toBe(4);
    expect(r.notes?.join(" ")).toMatch(/time limit/);
  });

  it("stops at once on a rate limit and never retries", async () => {
    const c = clock();
    let calls = 0;
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(5),
        audit: async (u) => {
          calls++;
          if (calls === 2) throw new DattoRateLimitedError("/v2/audit/device", 30);
          return audit(u);
        },
        ...c,
      }
    );
    expect(calls).toBe(2);
    expect(r.returned).toBe(1);
    expect(r.nextOffset).toBe(1);
    expect(r.notes?.join(" ")).toMatch(/HTTP 429.*Try again in 30 s/);
    // Machine-readable, so the tool can return a rate-limit error with the partial rows.
    expect(r.rateLimited?.retryAfterSeconds).toBe(30);
    expect(r.rateLimited?.message).toMatch(/429/);
  });

  it("says so when the site has more devices than the list limit", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      { listDevices: async () => devices(5), audit: async (u) => audit(u), ...c },
      { listLimit: 3 }
    );
    expect(r.totalDevices).toBe(3);
    expect(r.listTruncated).toBe(true);
    expect(r.notes?.join(" ")).toMatch(/more than 3 devices.*incomplete/);
    const full = await siteHardware("s", { listDevices: async () => devices(3), audit: async (u) => audit(u), ...c }, { listLimit: 3 });
    expect(full.listTruncated).toBeUndefined();
    expect(full.rateLimited).toBeUndefined();
  });

  it("reports other errors per device and carries on; notes devices with no manufacturer", async () => {
    const c = clock();
    const r = await siteHardware(
      "s",
      {
        listDevices: async () => devices(3),
        audit: async (u) => {
          if (u === "uid-1") throw new Error("audit not found");
          if (u === "uid-0") return { systemInfo: {} };
          return audit(u);
        },
        ...c,
      }
    );
    expect(r.returned).toBe(3);
    expect(r.devices.find((d) => d.deviceUid === "uid-1")?.error).toBe("audit not found");
    expect(r.devices.find((d) => d.deviceUid === "uid-0")?.manufacturer).toBeNull();
    expect(r.notes?.join(" ")).toMatch(/1 device\(s\) report no manufacturer/);
  });
});

describe("siteHardwareConfig", () => {
  it("uses the defaults when the variables are unset or empty", () => {
    expect(siteHardwareConfig({})).toEqual({ budgetMs: DEFAULT_BUDGET_MS, pageSize: DEFAULT_PAGE_SIZE, warnings: [] });
    expect(
      siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: " ", DATTO_SITE_HARDWARE_PAGE_SIZE: "" })
    ).toEqual({ budgetMs: 20_000, pageSize: 100, warnings: [] });
  });

  it("reads valid values", () => {
    expect(
      siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: "45000", DATTO_SITE_HARDWARE_PAGE_SIZE: " 25 " })
    ).toEqual({ budgetMs: 45_000, pageSize: 25, warnings: [] });
  });

  it("clamps out-of-range values and says so", () => {
    const low = siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: "10", DATTO_SITE_HARDWARE_PAGE_SIZE: "0" });
    expect(low.budgetMs).toBe(MIN_BUDGET_MS);
    expect(low.pageSize).toBe(1);
    const high = siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: "999999999", DATTO_SITE_HARDWARE_PAGE_SIZE: "1000" });
    expect(high.budgetMs).toBe(MAX_BUDGET_MS);
    expect(high.pageSize).toBe(MAX_PAGE_SIZE);
    expect(high.warnings.join(" ")).toMatch(/DATTO_SITE_HARDWARE_PAGE_SIZE=1000 is outside 1-250; using 250/);
  });

  it("ignores values that are not whole numbers and says so", () => {
    const r = siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: "20s", DATTO_SITE_HARDWARE_PAGE_SIZE: "-5" });
    expect(r.budgetMs).toBe(DEFAULT_BUDGET_MS);
    expect(r.pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toMatch(/DATTO_SITE_HARDWARE_BUDGET_MS is not a whole number; using the default/);
  });

  it("does not repeat an invalid value in the warning", () => {
    const r = siteHardwareConfig({ DATTO_SITE_HARDWARE_BUDGET_MS: "not-a-number-secret-value" });
    expect(r.warnings.join(" ")).not.toContain("not-a-number-secret-value");
  });
});

describe("hidden UDFs", () => {
  it("reads DATTO_HIDDEN_UDFS: numbers or udfN, commas or spaces, 1-300 only", () => {
    expect([...hiddenUdfKeys({ DATTO_HIDDEN_UDFS: "3, udf4 28;300" })].sort()).toEqual(["udf28", "udf3", "udf300", "udf4"]);
    for (const bad of ["3,x", "0", "301"]) expect(() => hiddenUdfKeys({ DATTO_HIDDEN_UDFS: bad })).toThrow(/not valid/);
    expect(hiddenUdfKeys({}).size).toBe(0);
  });

  it("hides listed UDFs that have a value, in a device and in a list, without changing the input", () => {
    const device = { hostname: "A", udf: { udf3: "KEY-1", udf4: null, udf5: "keep", udf28: "pw" } };
    const keys = hiddenUdfKeys({ DATTO_HIDDEN_UDFS: "3,4,28" });
    const hide = <T,>(v: T): T => redactToolResult({ structuredContent: v }, keys).structuredContent as T;
    const one = hide(device);
    expect(one.udf).toEqual({ udf3: HIDDEN, udf4: null, udf5: "keep", udf28: HIDDEN });
    expect(device.udf.udf3).toBe("KEY-1");
    const list = hide<unknown[]>([device, { hostname: "B" }]);
    expect((list[0] as typeof device).udf.udf28).toBe(HIDDEN);
    expect(list[1]).toEqual({ hostname: "B" });
  });

  it("changes nothing when no UDFs are listed", () => {
    const device = { udf: { udf3: "KEY-1" } };
    const result = { structuredContent: device };
    expect(redactToolResult(result, new Set())).toBe(result);
  });
});

describe("AuditPacer send spacing after a late wakeup", () => {
  it("never lets callers that wake together send closer than the gap", () => {
    const pacer = new AuditPacer();
    // Three callers reserve slots at 0, 300 and 600 ms...
    expect(pacer.reserve(0, 300)).toBe(0);
    expect(pacer.reserve(0, 300)).toBe(300);
    expect(pacer.reserve(0, 300)).toBe(600);
    expect(pacer.claimSend(0, 300)).toBe(0);
    // ...then the event loop stalls and the other two wake together at 852 ms.
    expect(pacer.claimSend(852, 300)).toBe(0);
    expect(pacer.claimSend(852, 300)).toBe(300); // must wait for the gap
    expect(pacer.claimSend(1152, 300)).toBe(0);
    // A new reservation queues after the last real send.
    expect(pacer.waitFor(1152)).toBe(300);
  });

  it("spaces concurrent scans whose sleeps all end late", async () => {
    let t = 0;
    const sends: number[] = [];
    const pacer = new AuditPacer();
    // Every sleep overruns: it ends 750 ms after the latest requested wake time,
    // so the overdue callers resume together, as after an event-loop stall.
    const sleep = async (ms: number) => {
      await Promise.resolve();
      t = Math.max(t, t + ms + 750);
    };
    const deps = {
      listDevices: async () => devices(1),
      audit: async (u: string, beforeSend: (stage?: "auth") => Promise<void>) => {
        await beforeSend();
        sends.push(t);
        return audit(u);
      },
      now: () => t,
      sleep,
      pacer,
    };
    await Promise.all(["a", "b", "c"].map((s) => siteHardware(s, deps, { gapMs: 300, budgetMs: 60_000 })));
    sends.sort((x, y) => x - y);
    for (let i = 1; i < sends.length; i++) expect(sends[i] - sends[i - 1]).toBeGreaterThanOrEqual(300);
  });
});
