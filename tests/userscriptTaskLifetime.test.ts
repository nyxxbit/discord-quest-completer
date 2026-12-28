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

import type { createGameSession } from "../gameSession";
import { pickExecutable } from "../questConfig";
import type { FakeGame } from "../types";
import { flush } from "./helpers/orionHarness";

const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const start = source.indexOf("        tailFor(type, name) {");
const end = source.indexOf("\n        // OAuth2", start);
assert.ok(start >= 0 && end > start);
const method = source.slice(start, end);
const sessionStart = source.indexOf("    const createGameSession = (");
const sessionEnd = source.indexOf("\n    async function main() {", sessionStart);
assert.ok(sessionStart >= 0 && sessionEnd > sessionStart);
const success = "success", failure = "failure";
const panelStart = source.indexOf('        SERVER_DRIVEN: ["GAME", "STREAM"],');
const panelEnd = source.indexOf("\n        removeTask(id) {", panelStart);
assert.ok(panelStart >= 0 && panelEnd > panelStart);
const panel = source.slice(panelStart, panelEnd);

function fixture(options: { onSubscribe?: (event: string, stop: () => void) => void; onAdd?: (stop: () => void) => void; onComplete?: () => Promise<void>; tail?: number; sibling?: boolean; } = {}) {
    const runtime = { running: true, cleanups: new Set<() => void>() };
    const listeners = new Map<string, Set<(value: any) => void>>();
    const timers = new Map<number, number>();
    let nextTimer = 0, now = 0, tick = () => {};
    let adds = 0, removes = 0, completes = 0, settled = false;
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
        } as any, // tailFor and generic are the userscript's own
        Logger: null as unknown as { tasks: Map<string, { cur: number; }>; startTicker(): void; },
        Date: { now: () => now },
        document: { getElementById: () => null },
        esc: (s: string) => s,
        setInterval: (fn: () => void) => { tick = fn; return 1; },
        clearInterval() {},
        CONST: { EVT: { HEARTBEAT: success, HEARTBEAT_FAIL: failure } },
        CONFIG: { PLAY_SESSION_TAIL_MIN: options.tail ?? 0 },
        SYS: { MAX_TIME: 1500000, HEARTBEAT_GRACE: 90000, MAX_TASK_FAILURES: 5 },
        setTimeout: (_fn: () => void, ms: number) => { const id = ++nextTimer; timers.set(id, ms); return id; },
        clearTimeout: (id?: number) => { if (id != null) timers.delete(id); },
        rnd: (min: number) => min,
        describeHeartbeatError: () => "fixture",
    };
    env.Logger = new Function("env", `const {RUNTIME, Date, document, esc, setInterval, clearInterval} = env; return {tasks: new Map(), render() {}, log() {}, ${panel}};`)(env);
    env.Logger.startTicker();
    const make = new Function("env", "const {" + Object.keys(env).join(",") + "} = env;\n" + source.slice(sessionStart, sessionEnd) + "\nObject.assign(Tasks, {" + method + "}); return createGameSession;") as (context: typeof env) => typeof createGameSession;
    const session = make(env)({
        load: async () => ({ id: "app", name: "fixture" }) as FakeGame,
        add() { adds++; options.onAdd?.(stop); },
        remove() { removes++; },
        tail: game => env.Tasks.tailFor("GAME", game.name),
        isRunning: () => runtime.running,
        onError() {},
    });
    let work!: Promise<void>;
    session.join({
        isActive: () => runtime.running && !settled,
        run: seat => work = env.Tasks.generic({ id: "q" }, { id: "q", appId: "app", name: "q", target: 10, keyName: "PLAY_ON_DESKTOP" }, "GAME", "PLAY_ON_DESKTOP", {}, seat).finally(() => { settled = true; }),
    });
    /** Another quest of the same game, until the returned function ends it. */
    function join() {
        let playing = true, end = () => {};
        session.join({ isActive: () => runtime.running && playing, run: () => new Promise<void>(resolve => { end = resolve; }) });
        return () => { playing = false; end(); };
    }
    if (options.sibling) join();
    void session.run();
    // Tests can inspect settlement without creating an unhandled rejection.
    void work.catch(() => {});
    return {
        work, stop, attempts, join,
        tailing: () => [...timers.values()].includes(60_000 * 0.4),
        /** What the panel shows for the quest after this many seconds without a heartbeat. */
        shownAfter: (seconds: number) => {
            for (; seconds > 0; seconds--) { now += 1000; tick(); }
            return env.Logger.tasks.get("q")!.cur;
        },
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
        await flush();
        assert.equal(h.tailing(), !sibling);
        assert.equal(h.count().settled, sibling);
        assert.equal(h.count().removes, 0);
        h.stop();
        await flush();
        assert.equal(h.tailing(), false);
        assert.equal(h.count().settled, true);
        assert.equal(h.count().removes, sibling ? 0 : 1);
    }
});

test("standalone panel counts between heartbeats only while a quest plays alone", async () => {
    const h = fixture();
    await flush();
    try {
        h.savedHeartbeat(1)();
        assert.equal(h.shownAfter(2), 3);
        const leave = h.join();
        assert.equal(h.shownAfter(3), 3, "Discord may be crediting the one that joined");
        h.savedHeartbeat(2)();
        assert.equal(h.shownAfter(3), 2);
        leave();
        await flush();
        assert.equal(h.shownAfter(3), 2, "nothing says this quest got the seconds since its last heartbeat");
        h.savedHeartbeat(4)();
        assert.equal(h.shownAfter(3), 7);
    } finally { h.stop(); }
});
