/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests regression harness. No Discord client or network calls.
 * The real orion.ts is loaded with controlled Vencord dependencies and fake task I/O.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { COMPANION_EVENT_CODES, subscribeCompanionEvents } from "../companionEvents";
import { createOrionHarness, fakeQuest, flush } from "./helpers/orionHarness";

test("actual engine fills independent lanes after sequential manual accepts", async () => {
    const q = [fakeQuest("g1", "game"), fakeQuest("v1", "video", false), fakeQuest("g2", "game", false),
        fakeQuest("v2", "video", false), fakeQuest("v3", "video", false), fakeQuest("g3", "game", false)];
    const h = createOrionHarness(q);
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["g1"]);
        for (const quest of q.slice(1)) {
            quest.userStatus = { enrolledAt: "2026-01-01" };
            await h.advance(); await h.advance(); await h.advance();
        }
        assert.deepEqual(new Set(h.starts.map(w => w.id)), new Set(["g1", "g2", "v1", "v2", "v3"]));
        assert.equal(h.starts.length, 5);
        assert.deepEqual(h.engine.readSchedulerSnapshot().lanes.game, { limit: 2, running: 2, waiting: 1 });
        assert.deepEqual(h.engine.readSchedulerSnapshot().lanes.video, { limit: 3, running: 3, waiting: 0 });
        assert.equal(h.requests.length, 0);
    } finally { await h.dispose(); }
});

test("quests of one game share a slot and a process, whenever they were accepted", async () => {
    const q = [fakeQuest("a1", "game", true, "A"), fakeQuest("b1", "game", true, "B"),
        fakeQuest("a2", "game", true, "A"), fakeQuest("a3", "game", false, "A")];
    const h = createOrionHarness(q);
    h.settings.gameConcurrency = 1;
    const ids = () => h.starts.map(w => w.id);
    try {
        await h.start();
        assert.deepEqual(ids(), ["a1", "a2"]);
        q[3].userStatus = { enrolledAt: "2026-01-01" };
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(ids(), ["a1", "a2", "a3"], "accepted mid-session, it must not wait for a slot");
        const snapshot = h.engine.readSchedulerSnapshot();
        assert.deepEqual(snapshot.lanes.game, { limit: 1, running: 1, waiting: 1 });
        assert.deepEqual(Object.keys(snapshot.quests).filter(id => snapshot.quests[id].state === "running"), ["a1", "a2", "a3"]);
        assert.deepEqual(h.processes.map(game => game.id), ["A"]);

        for (const n of [0, 1]) h.starts[n].finish();
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(ids(), ["a1", "a2", "a3"], "the slot is taken until the last quest is out");
        assert.deepEqual(h.processes.map(game => game.id), ["A"]);
        h.starts[2].finish();
        await flush();
        assert.deepEqual(ids(), ["a1", "a2", "a3", "b1"]);
        assert.deepEqual(h.processes.map(game => game.id), ["B"]);
    } finally { await h.dispose(); }
});

test("pausing one quest of a game leaves its process to the others, and resuming joins it again", async () => {
    const h = createOrionHarness([fakeQuest("a1", "game", true, "A"), fakeQuest("a2", "game", true, "A"), fakeQuest("b1", "game")]);
    h.settings.gameConcurrency = 1;
    try {
        await h.start();
        const [process] = h.processes;
        h.engine.pauseQuest("a1");
        h.starts[0].interrupt();
        for (let n = 0; n < 3; n++) await h.advance();
        assert.equal(h.processes[0], process);
        h.engine.resumeQuest("a1");
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.starts.map(w => w.id), ["a1", "a2", "a1"]);
        assert.deepEqual(h.processes, [process]);
    } finally { await h.dispose(); }
});

test("a quest is not lost to a session the lane dropped while it was queued", async () => {
    const q = [fakeQuest("b1", "game"), fakeQuest("a1", "game", true, "A"), fakeQuest("a2", "game", false, "A")];
    const h = createOrionHarness(q);
    h.settings.gameConcurrency = 1;
    try {
        await h.start();
        h.engine.pauseQuest("a1"); // the only quest of its session, which never got a slot
        q[2].userStatus = { enrolledAt: "2026-01-01" };
        for (let n = 0; n < 3; n++) await h.advance();
        h.starts[0].finish();
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.starts.map(w => w.id), ["b1", "a2"]);
    } finally { await h.dispose(); }
});

test("worker dispatch honors a new suspended state between scans", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("queued")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        h.state.suspended = true;
        h.starts[0].finish();
        await flush();
        await h.advance(1500); // let the lane wake, but not the next store scan
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        assert.deepEqual(h.requests, []);
        await h.advance(2500); // next scan stops the engine with its normal reason
        assert.equal(h.engine.isEngineRunning(), false);
    } finally { await h.dispose(); }
});

test("an enrollment block leaves new quests alone and lets accepted ones finish", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("accepted"), fakeQuest("new", "video", false)]);
    h.settings.videoConcurrency = 1;
    h.settings.autoEnroll = true;
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        h.state.blocked = true; // lands mid-run, with both other quests already queued
        for (const n of [0, 1]) {
            h.starts[n].finish();
            await flush();
            await h.advance(1500);
        }
        assert.deepEqual(h.starts.map(w => w.id), ["first", "accepted"]);
        for (let n = 0; n < 6 && h.engine.isEngineRunning(); n++) await h.advance();
        assert.equal(h.engine.isEngineRunning(), false);
        assert.deepEqual(h.requests, []);
        assert.match(h.engine.getLastRunOutcome() ?? "", /1 quest\(s\) wait until/);
    } finally { await h.dispose(); }
});

test("completed or expired queued quests are not dispatched from a stale snapshot", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("complete"), fakeQuest("expired"), fakeQuest("valid")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        h.store.quests.get("complete")!.userStatus!.completedAt = "2026-11-01";
        h.store.quests.get("expired")!.config!.expiresAt = "2020-01-01";
        h.starts[0].finish();
        await flush();
        // Each discarded reservation may consume an existing startup stagger; none may
        // start the handler. Advance all three stagger boundaries, not just the first.
        for (let n = 0; n < 3; n++) await h.advance(1500);
        assert.deepEqual(h.starts.map(w => w.id), ["first", "valid"]);
        assert.deepEqual(h.requests, []);
    } finally { await h.dispose(); }
});


test("a transient different identity cannot strand an unstarted generation", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("queued")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        // Simulate a delayed or unavailable UserStore listener: the lane alone observes B.
        // The previous quest has finished in Discord; this case isolates the
        // unstarted queued generation's ownership during a transient mismatch.
        h.store.quests.get("first")!.userStatus!.completedAt = "2026-01-01";
        h.state.account = "B";
        h.starts[0].finish();
        await flush();
        await h.advance(1500);
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        h.state.account = "A";
        // The same run is healthy again. A dropped queue reservation must not live forever.
        await h.advance(2500);
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.starts.map(w => w.id), ["first", "queued"]);
    } finally { await h.dispose(); }
});

test("a temporary unknown identity defers new workers without losing the queue forever", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("queued")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        h.state.account = null;
        h.starts[0].finish();
        await flush();
        await h.advance(1500);
        assert.deepEqual(h.starts.map(w => w.id), ["first"]);
        h.state.account = "A";
        await h.advance(2500);
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.starts.map(w => w.id), ["first", "queued"]);
    } finally { await h.dispose(); }
});

test("Stop then Start cannot reuse an unsettled generation or erase the replacement lane", async () => {
    const h = createOrionHarness([fakeQuest("first"), fakeQuest("queued")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        const old = h.starts[0];
        h.engine.stopOrion();
        assert.equal(old.signal?.aborted, true);
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["first", "queued"]);
        assert.equal(h.engine.readSchedulerSnapshot().lanes.video.running, 1);
        old.finish();
        await flush();
        await h.advance(1500);
        await h.advance(2500);
        assert.equal(h.engine.readSchedulerSnapshot().lanes.video.running, 1);
        assert.equal(h.starts.filter(w => w.id === "first").length, 1);
        h.starts[1].finish();
        await flush();
        for (let n = 0; n < 4; n++) await h.advance();
        assert.equal(h.starts.filter(w => w.id === "first").length, 2);
        assert.notEqual(h.starts[2].generation, old.generation);
    } finally { await h.dispose(); }
});

test("empty active store does not end the run before its last worker settles", async () => {
    const q = fakeQuest("last");
    const h = createOrionHarness([q]);
    try {
        await h.start();
        q.userStatus!.completedAt = "2026-11-01";
        await h.advance(1500);
        await h.advance(2500);
        assert.equal(h.engine.isEngineRunning(), true);
        h.starts[0].finish();
        await flush();
        await h.advance(2500);
        assert.equal(h.engine.isEngineRunning(), false);
    } finally { await h.dispose(); }
});

test("idle scans stay quiet while submissions retain cycle events", async () => {
    const first = fakeQuest("first");
    const next = fakeQuest("next", "video", false);
    const h = createOrionHarness([first, next]);
    const codes = [COMPANION_EVENT_CODES.CYCLE_STARTED, COMPANION_EVENT_CODES.CYCLE_PROCESSING, COMPANION_EVENT_CODES.CYCLE_COMPLETED];
    const seen: string[] = [];
    const unsubscribe = subscribeCompanionEvents(event => {
        if (event.category === "cycle") seen.push(event.code);
    });
    const cycleInfo = () => h.logs.filter(log => log.level === "info" && /\[Cycle\] (Starting loop|Processing:|Loop #)/.test(log.message));
    try {
        await h.start();
        assert.deepEqual(seen, codes);
        const before = cycleInfo().length;
        assert.equal(before, 3);
        for (let n = 0; n < 3; n++) {
            await h.advance(2500);
            await h.advance(4000);
        }
        assert.deepEqual(seen, codes);
        assert.equal(cycleInfo().length, before);
        assert.equal(h.logs.filter(log => log.level === "debug" && log.message.includes("No new work.")).length, 3);
        next.userStatus = { enrolledAt: "2026-01-01" };
        await h.advance(2500);
        await h.advance(1500);
        assert.deepEqual(seen, [...codes, ...codes]);
        assert.equal(cycleInfo().length, before + 3);
        assert.deepEqual(h.starts.map(worker => worker.id), ["first", "next"]);
    } finally { unsubscribe(); await h.dispose(); }
});
