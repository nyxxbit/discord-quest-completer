/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * The browser globals the engine uses and Sunbird does not have. Sunbird freezes globalThis before
 * a plugin runs, so they cannot be added there: tools/build-phoenix.mjs has esbuild put these
 * exports wherever the bundle names one.
 */

declare const phoenix: any;

const live = new Set<number>();
let lastTimer = 0;

const HOUR = 3_600_000;

/** Sunbird ends a sleep after an hour, and Discord can ask for a longer wait before a retry. */
async function after(id: number, ms: number, fn: () => void) {
    do await phoenix.sleep(Math.min(ms, HOUR)); while ((ms -= HOUR) > 0 && live.has(id));
    if (live.has(id)) fn();
}

export const setTimeout = (fn: () => void, ms = 0) => {
    const id = ++lastTimer;
    live.add(id);
    after(id, ms, () => { live.delete(id); fn(); });
    return id;
};
export const setInterval = (fn: () => void, ms = 0) => {
    const id = ++lastTimer;
    live.add(id);
    const tick = () => after(id, ms, () => { try { fn(); } finally { tick(); } });
    tick();
    return id;
};
export const clearTimeout = (id: number) => { live.delete(id); };
export const clearInterval = clearTimeout;

/** Sunbird prints anything but a string as JSON, and the JSON of an Error is {}. */
const print = (level: "debug" | "info" | "warn" | "error") => (...args: unknown[]) =>
    phoenix.log[level](...args.map(arg => arg instanceof Error ? `${arg}\n${arg.stack}` : arg));
export const console = { debug: print("debug"), log: print("info"), info: print("info"), warn: print("warn"), error: print("error") };

export class AbortController {
    private listeners = new Set<() => void>();
    signal = {
        aborted: false,
        addEventListener: (_: "abort", fn: () => void) => { this.listeners.add(fn); },
        removeEventListener: (_: "abort", fn: () => void) => { this.listeners.delete(fn); },
    };
    abort() {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        for (const fn of [...this.listeners]) fn();
        this.listeners.clear();
    }
}
