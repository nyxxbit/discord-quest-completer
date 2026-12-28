/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * Standalone resource lifetime checks. Execute the real generic method with
 * fake stores/timers; no Discord I/O and no browser globals.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createGameSession } from "../gameSession";
import { pickExecutable } from "../questConfig";
import type { FakeGame } from "../types";
import { flush } from "./helpers/orionHarness";

const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const start = source.indexOf("        async generic(q, t, type, fallbackKey, s, seat) {");
const end = source.indexOf("\n        // OAuth2", start);
assert.ok(start >= 0 && end > start);
const method = source.slice(start, end);
const success = "success", failure = "failure";

function fixture(options: { onSubscribe?: (event: string, stop: () => void) => void; onAdd?: (stop: () => void) => void; onComplete?: () => Promise<void>; tail?: number; sibling?: boolean; } = {}) {
    const runtime = { running: true, cleanups: new Set<() => void>() };
    const listeners = new Map<string, Set<(value: any) => void>>();
    const timers = new Map<number, number>();
    const updates: { serverAt?: number | null; }[] = [];
    let nextTimer = 0;
    let adds = 0, removes = 0, completes = 0, sleeps = 0, settled = false;
    const attempts: string[] = [];
    const stop = () => {
        runtime.running = false;
        for (const cleanup of [...runtime.cleanups]) cleanup();
        runtime.cleanups.clear();
    };
    const env = {
        RUNTIME: runtime,
        Mods: { Dispatcher: {
            subscribe(event: string, fn: (value: any) => void) {
                attempts.push(event);
                const set = listeners.get(event) ?? new Set();
                set.add(fn);
                listeners.set(event, set);
                options.onSubscribe?.(event, stop);
            },
            unsubscribe(event: string, fn: (value: any) => void) { listeners.get(event)?.delete(fn); },
        } },
        Tasks: {
            readProgress: (status: any, key: string) => status?.progress?.[key]?.value ?? 0,
            async finish() { completes++; await options.onComplete?.(); },
            failTask() {},
        },
        Logger: { updateTask(_id: string, data: { serverAt?: number | null; }) { updates.push(data); }, log() {} },
        CONST: { EVT: { HEARTBEAT: success, HEARTBEAT_FAIL: failure } },
        CONFIG: { PLAY_SESSION_TAIL_MIN: options.tail ?? 0 },
        SYS: { MAX_TIME: 1500000, HEARTBEAT_GRACE: 90000, MAX_TASK_FAILURES: 5 },
        setTimeout: (_fn: () => void, ms: number) => { const id = ++nextTimer; timers.set(id, ms); return id; },
        clearTimeout: (id?: number) => { if (id != null) timers.delete(id); },
        rnd: (min: number) => min,
        sleep: async () => { sleeps++; },
        describeHeartbeatError: () => "fixture",
    };
    const make = new Function("env", "const {" + Object.keys(env).filter(k => k !== "Tasks").join(",") + "} = env;\nconst Tasks = env.Tasks; return {" + method + "};") as (context: typeof env) => { generic(...args: any[]): Promise<void>; };
    const tasks = make(env);
    const session = createGameSession({
        load: async () => ({ id: "app", name: "fixture" }) as FakeGame,
        add() { adds++; options.onAdd?.(stop); },
        remove() { removes++; },
        isRunning: () => runtime.running,
        onError() {},
    });
    let work!: Promise<void>;
    session.join({
        isActive: () => runtime.running && !settled,
        run: seat => work = tasks.generic.call({ ...env.Tasks, ...tasks }, { id: "q" }, { id: "q", appId: "app", name: "q", target: 10, keyName: "PLAY_ON_DESKTOP" }, "GAME", "PLAY_ON_DESKTOP", {}, seat).finally(() => { settled = true; }),
    });
    if (options.sibling) session.join({ isActive: () => runtime.running, run: () => new Promise(() => {}) });
    void session.run();
    // Tests can inspect settlement without creating an unhandled rejection.
    void work.catch(() => {});
    return {
        work, stop, attempts,
        tailed: () => sleeps > 0,
        /** Whether the dashboard keeps counting on its own until the next heartbeat. */
        estimates: () => updates.at(-1)?.serverAt != null,
        count: () => ({ adds, removes, completes, settled, listeners: [...listeners.values()].reduce((n, v) => n + v.size, 0), timers: timers.size, cleanups: runtime.cleanups.size }),
        savedHeartbeat: (value = 10) => {
            const saved = [...(listeners.get(success) ?? [])];
            return () => { for (const cb of saved) cb({ questId: "q", userStatus: { progress: { PLAY_ON_DESKTOP: { value } } } }); };
        },
        /** The timer behind the 25 minute limit, which is replaced each time it is pushed back. */
        limit: () => [...timers].find(([, ms]) => ms === 1500000)?.[0],
    };
}

test("the game claims the executable Discord lists for it", async () => {
    const from = source.indexOf("        async fetchGameData(");
    const API = { get: async ({ url }: { url: string; }) => ({ body: url === "/games?game_ids=app" ? [{ name: "fixture", executables: [{ os: "win32", name: "win64/listed.exe" }] }] : [] }) };
    const tasks = new Function("Mods", "Logger", `return {${source.slice(from, source.indexOf("\n        },", from))}}};`)({ API }, { log() {} });
    const game = await tasks.fetchGameData.call({ sanitize: (s: string) => s, pickExecutable }, "app", "fixture");
    assert.equal(game.exePath, "c:/program files/fixture/win64/listed.exe");
});

test("standalone partial subscribe failure rolls back acquired listeners, timers and process", async () => {
    const h = fixture({ onSubscribe: event => { if (event === failure) throw Error("partial subscription"); } });
    await assert.rejects(h.work, /partial subscription/);
    assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 0, settled: true, listeners: 0, timers: 0, cleanups: 0 });
});

test("standalone Stop reentering the first subscription cannot install another listener", async () => {
    const h = fixture({ onSubscribe: (event, stop) => { if (event === success) stop(); } });
    await flush();
    assert.deepEqual(h.attempts, [success]);
    assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 0, settled: true, listeners: 0, timers: 0, cleanups: 0 });
});

test("standalone Stop during resource acquisition must not leave a process or start watchers", async () => {
    const h = fixture({ onAdd: stop => stop() });
    await flush();
    assert.deepEqual(h.attempts, []);
    assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 0, settled: true, listeners: 0, timers: 0, cleanups: 0 });
});

test("standalone already-delivered duplicate terminal heartbeat cannot start another completion", async () => {
    let done!: () => void;
    const pending = new Promise<void>(resolve => { done = resolve; });
    const h = fixture({ onComplete: () => pending });
    try {
        await flush();
        const beat = h.savedHeartbeat();
        beat(); beat();
        await flush();
        assert.equal(h.count().completes, 1);
        assert.equal(h.count().timers, 0);
        assert.equal(h.count().listeners, 0);
    } finally { done(); await h.work; }
    assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 1, settled: true, listeners: 0, timers: 0, cleanups: 0 });
});

test("standalone Stop during completion removes resources immediately but awaits settlement", async () => {
    let done!: () => void;
    const pending = new Promise<void>(resolve => { done = resolve; });
    const h = fixture({ onComplete: () => pending });
    try {
        await flush();
        h.savedHeartbeat()();
        await flush();
        h.stop();
        await flush();
        assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 1, settled: false, listeners: 0, timers: 0, cleanups: 0 });
    } finally { done(); await h.work; }
    assert.equal(h.count().settled, true);
});

test("standalone completion rejection propagates through the worker promise", async () => {
    const h = fixture({ onComplete: async () => { throw Error("completion rejected"); } });
    const rejected = assert.rejects(h.work, /completion rejected/);
    await flush();
    h.savedHeartbeat()();
    await rejected;
    assert.deepEqual(h.count(), { adds: 1, removes: 1, completes: 1, settled: true, listeners: 0, timers: 0, cleanups: 0 });
});

test("standalone time limit counts from the last credit", async () => {
    const h = fixture();
    await flush();
    const first = h.limit();
    assert.ok(first);
    h.savedHeartbeat(0)();
    assert.equal(h.limit(), first, "a beat without credit is not progress");
    h.savedHeartbeat(5)();
    assert.notEqual(h.limit(), first);
    h.stop();
    await flush();
    assert.equal(h.count().timers, 0);
});

test("standalone play session tail is left to the last quest of the game", async () => {
    for (const sibling of [true, false]) {
        const h = fixture({ tail: 1, sibling });
        await flush();
        h.savedHeartbeat()();
        await h.work;
        assert.equal(h.tailed(), !sibling);
        assert.equal(h.count().removes, sibling ? 0 : 1);
        h.stop();
    }
});

test("standalone dashboard counts between heartbeats only for a quest playing alone", async () => {
    for (const sibling of [true, false]) {
        const h = fixture({ sibling });
        await flush();
        h.savedHeartbeat(0)();
        assert.equal(h.estimates(), !sibling);
        h.stop();
    }
});
