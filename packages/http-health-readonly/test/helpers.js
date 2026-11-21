import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createHistory } from "../src/history.js";
import { createService } from "../src/service.js";
import { createStore } from "../src/store.js";
import fsPromises from "node:fs/promises";

export const NOW = new Date("2026-11-18T12:00:00Z");
export const DAY_MS = 86400000;

export function validToFor(clockMs, days) {
  return new Date(clockMs + days * DAY_MS + 3600000).toUTCString();
}

export function makeClock(startMs = NOW.getTime()) {
  let current = startMs;
  return {
    now: () => current,
    date: () => new Date(current),
    advance(ms) {
      current += ms;
    },
    set(ms) {
      current = ms;
    },
  };
}

export function makeTarget(overrides = {}) {
  return {
    name: "api",
    url: "https://api.example.test/status",
    project: "proj-a",
    expectStatus: 200,
    bodyRegex: null,
    bodyRegexSource: null,
    ...overrides,
  };
}

export function makeRequest(route) {
  const calls = [];
  const request = (url, options, callback) => {
    const call = { url: new URL(url), options, destroyed: false };
    calls.push(call);
    const req = new EventEmitter();
    req.destroy = () => {
      call.destroyed = true;
    };
    req.end = () => {
      setImmediate(() => {
        const plan = route(call, calls.length);
        if (plan.hang) return;
        if (plan.error) {
          req.emit("error", Object.assign(new Error("network failure detail"), { code: plan.error }));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = plan.status ?? 200;
        res.headers = plan.headers ?? {};
        res.socket = plan.noSocket
          ? undefined
          : {
              getPeerCertificate: () => {
                if (plan.certThrows) throw new Error("cert boom");
                return plan.cert ?? {};
              },
            };
        res.destroy = () => {
          call.responseDestroyed = true;
          setImmediate(() => res.emit("close"));
        };
        callback(res);
        setImmediate(() => {
          if (plan.resError) {
            res.emit("error", Object.assign(new Error("reset"), { code: plan.resError }));
            return;
          }
          for (const chunk of plan.chunks ?? []) res.emit("data", Buffer.from(chunk));
          res.emit("end");
        });
      });
    };
    return req;
  };
  return { request, calls };
}

export function tempBase(label) {
  const base = path.join(import.meta.dirname, `.tmp-${label}-${process.pid}-${randomBytes(3).toString("hex")}`);
  fs.mkdirSync(base, { recursive: true });
  return {
    base,
    dir: path.join(base, "state"),
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export function makeStack({ dir, targets = [makeTarget()], timezone = "UTC", probe, clock = makeClock(), timeoutMs = 1000, pid, random }) {
  const config = { targets, stateDir: dir, timezone, timeoutMs };
  const store = createStore({ dir, fs: fsPromises, sleep: async () => {} });
  const history = createHistory({ store, timezone, now: clock.date, pid, random });
  const service = createService({ config, probe, history, now: clock.date });
  return { config, store, history, service, clock };
}

export function okProbe(overrides = {}) {
  const calls = [];
  const probe = async (target) => {
    calls.push(target.name);
    return { status: 200, latencyMs: 120, ok: true, errorClass: null, tlsExpiresAt: "2027-01-01T00:00:00.000Z", tlsDaysToExpiry: 44, ...overrides };
  };
  probe.calls = calls;
  return probe;
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}
