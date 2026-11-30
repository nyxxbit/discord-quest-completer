/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createSchedulerLane, type SchedulerLaneOptions } from "../schedulerLane";
import { TaskControlRegistry } from "../taskControl";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
}
async function flush() {
    for (let n = 0; n < 30; n++) await Promise.resolve();
}
function fixture(limit: number, stagger = async () => {}) {
    let alive = true;
    const starts: string[] = [];
    const errors: unknown[] = [];
    const boundaries: string[] = [];
    const options: SchedulerLaneOptions = {
        getLimit: () => limit,
        isRunning: () => alive,
        stagger,
        onError: e => errors.push(e),
        onBegin: n => boundaries.push("begin:" + n),
        onEnd: () => boundaries.push("end"),
    };
    const lane = createSchedulerLane(options);
    function task(id: string) {
        const done = deferred();
        let active = true;
        return {
            isActive: () => active,
            run: () => { starts.push(id); return done.promise; },
            cancel: () => { active = false; },
            finish: done.resolve,
        };
    }
    return { lane, starts, errors, boundaries, task, stop: () => { alive = false; lane.close(); } };
}

test("game and video lanes refill independently at 2 and 3 slots", async () => {
    const g = fixture(2), v = fixture(3);
    const ga = g.task("g1"), gb = g.task("g2"), gc = g.task("g3");
    const va = v.task("v1"), vb = v.task("v2"), vc = v.task("v3"), vd = v.task("v4");
    g.lane.submit([ga]); await flush();
    v.lane.submit([va]); await flush();
    g.lane.submit([gb, gc]); v.lane.submit([vb, vc, vd]); await flush();
    assert.deepEqual(g.starts, ["g1", "g2"]);
    assert.deepEqual(v.starts, ["v1", "v2", "v3"]);
    vb.finish(); await flush();
    assert.deepEqual(v.starts, ["v1", "v2", "v3", "v4"]);
    assert.deepEqual(g.starts, ["g1", "g2"]);
    ga.finish(); await flush();
    assert.deepEqual(g.starts, ["g1", "g2", "g3"]);
    gb.finish(); gc.finish(); va.finish(); vc.finish(); vd.finish(); await flush();
    assert.equal(g.lane.busy(), false); assert.equal(v.lane.busy(), false);
    assert.deepEqual(g.boundaries, ["begin:2", "end"]);
    assert.deepEqual(v.boundaries, ["begin:3", "end"]);
});

test("stagger is preserved across submissions and stop drops delayed work", async () => {
    const delay = deferred();
    const f = fixture(2, () => delay.promise);
    const a = f.task("a"), b = f.task("b");
    f.lane.submit([a]); await flush();
    f.lane.submit([b]); await flush();
    assert.deepEqual(f.starts, ["a"]);
    f.stop(); delay.resolve(); a.finish(); await flush();
    assert.deepEqual(f.starts, ["a"]);
    assert.deepEqual(f.boundaries, ["begin:2", "end"]);
    assert.equal(f.lane.busy(), false);
});

test("cancelled queued generation cannot start; resumed generation waits for old settlement", async () => {
    const f = fixture(1);
    const r = new TaskControlRegistry();
    const held = f.task("held");
    const old = r.create("q");
    const started: number[] = [];
    const schedule = (generation: number) => ({
        isActive: () => r.isActive("q", generation),
        run: async () => { started.push(generation); r.markStarted("q", generation); r.release("q", generation); },
    });
    f.lane.submit([held, schedule(old.generation)]); await flush();
    r.pause("q"); r.resume("q");
    const fresh = r.create("q");
    f.lane.submit([schedule(fresh.generation)]);
    held.finish(); await flush();
    assert.deepEqual(started, [fresh.generation]);
    assert.equal(f.lane.busy(), false);
});

test("worker rejection frees a slot without an unhandled rejection", async () => {
    const f = fixture(1);
    const b = f.task("b");
    const failure = Error("failure");
    f.lane.submit([{ isActive: () => true, run: async () => { throw failure; } }, b]);
    await flush();
    assert.deepEqual(f.errors, [failure]);
    assert.deepEqual(f.starts, ["b"]);
    b.finish(); await flush();
    assert.equal(f.lane.busy(), false);
});

test("limit updates only after the current lane drains", async () => {
    let limit = 1;
    const starts: string[] = [];
    const boundaries: number[] = [];
    const a = deferred(), b = deferred(), c = deferred(), d = deferred();
    const lane = createSchedulerLane({
        getLimit: () => limit, isRunning: () => true, stagger: async () => {},
        onError: e => { throw e; }, onBegin: n => boundaries.push(n),
    });
    const task = (id: string, p: Promise<void>) => ({ isActive: () => true, run: () => { starts.push(id); return p; } });
    lane.submit([task("a", a.promise)]); await flush();
    limit = 2;
    lane.submit([task("b", b.promise)]); await flush();
    assert.deepEqual(starts, ["a"]);
    a.resolve(); await flush(); b.resolve(); await flush();
    lane.submit([task("c", c.promise), task("d", d.promise)]); await flush();
    assert.deepEqual(starts, ["a", "b", "c", "d"]);
    assert.deepEqual(boundaries, [1, 2]);
    c.resolve(); d.resolve(); await flush();
    assert.equal(lane.busy(), false);
});

test("a generation cannot acquire the started state twice", () => {
    const r = new TaskControlRegistry();
    const control = r.create("q");
    assert.equal(r.markStarted("q", control.generation), true);
    assert.equal(r.markStarted("q", control.generation), false);
    assert.equal(r.isActive("q", control.generation), true);
    r.release("q", control.generation);
});

test("a queued task that loses eligibility is discarded without occupying a slot", async () => {
    const f = fixture(1);
    const first = f.task("first"), stale = f.task("stale"), fresh = f.task("fresh");
    f.lane.submit([first, stale]); await flush();
    stale.cancel();
    f.lane.submit([fresh]);
    first.finish(); await flush();
    assert.deepEqual(f.starts, ["first", "fresh"]);
    fresh.finish(); await flush();
    assert.equal(f.lane.busy(), false);
});

test("close during a reserved worker microtask prevents that worker from starting", async () => {
    const f = fixture(1);
    const a = f.task("a");
    f.lane.submit([a]);
    f.stop();
    await flush();
    assert.deepEqual(f.starts, []);
    assert.equal(f.lane.busy(), false);
});
