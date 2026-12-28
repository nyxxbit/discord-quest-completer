/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * The browser globals the engine uses and QuickJS does not have. index.ts imports this first.
 */

declare const phoenix: any;

const g = globalThis as any;
const live = new Set<number>();
let lastTimer = 0;

const after = (id: number, ms: number, fn: () => void) => phoenix.sleep(ms).then(() => { if (live.has(id)) fn(); });

g.setTimeout ??= (fn: () => void, ms = 0) => {
    const id = ++lastTimer;
    live.add(id);
    after(id, ms, () => { live.delete(id); fn(); });
    return id;
};
g.setInterval ??= (fn: () => void, ms = 0) => {
    const id = ++lastTimer;
    live.add(id);
    const tick = () => after(id, ms, () => { try { fn(); } finally { tick(); } });
    tick();
    return id;
};
g.clearTimeout ??= (id: number) => { live.delete(id); };
g.clearInterval ??= g.clearTimeout;
g.queueMicrotask ??= (fn: () => void) => { Promise.resolve().then(fn); };
g.console ??= {
    debug: (...args: unknown[]) => phoenix.log.debug(...args),
    log: (...args: unknown[]) => phoenix.log.info(...args),
    warn: (...args: unknown[]) => phoenix.log.warn(...args),
    error: (...args: unknown[]) => phoenix.log.error(...args),
};

g.AbortController ??= class {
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
};
