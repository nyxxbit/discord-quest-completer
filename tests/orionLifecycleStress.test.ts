/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests lifecycle stress test. Fixed seeds, mocked client boundaries and no network.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createOrionHarness, fakeQuest, flush } from "./helpers/orionHarness";

function rng(seed: number) {
    let x = seed >>> 0;
    return (n: number) => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) % n;
    };
}

for (const seed of [1, 7, 19, 42, 93, 123, 256, 1024, 65535, 99991, 0x12345678, 0x9e3779b9]) {
    test(`seeded lifecycle stress: seed=${seed}`, async () => {
        const pick = rng(seed);
        const quests = Array.from({ length: 8 }, (_, i) => fakeQuest("q" + i, i % 2 ? "game" : "video", i < 2, "app" + i % 4));
        const appOf = (id: string) => "app" + Number(id.slice(1)) % 4;
        const h = createOrionHarness(quests);
        const finished = new Set<(typeof h.starts)[number]>();

        const excluded = new Set<string>();
        const trace: string[] = [];
        try {
            await h.start();
            for (let step = 0; step < 96; step++) {
                const q = quests[pick(quests.length)];
                const workers = h.starts.filter(w => !finished.has(w));
                const action = pick(11);
                trace.push(`${step}:${action}:${q.id}`);
                switch (action) {
                    case 0:
                        if (!q.userStatus?.enrolledAt && !q.userStatus?.completedAt) q.userStatus = { enrolledAt: "2026-01-01" };
                        break;
                    case 1:
                        h.engine.pauseQuest(q.id);
                        break;
                    case 2:
                        h.engine.resumeQuest(q.id);
                        break;
                    case 3:
                        h.engine.pauseAllQuests();
                        break;
                    case 4:
                        h.engine.resumeAllQuests();
                        break;
                    case 5:
                    case 6: {
                        const w = workers[pick(Math.max(1, workers.length))];
                        if (w) {
                            finished.add(w);
                            if (action === 5) w.finish();
                            else w.interrupt();
                        }
                        break;
                    }
                    case 7:
                        h.engine.stopOrion();
                        await h.start();
                        break;
                    case 8:
                        h.settings.gameConcurrency = 1 + pick(3);
                        h.settings.videoConcurrency = 1 + pick(4);
                        break;
                    case 9:
                        h.state.account = null;
                        await h.advance();
                        h.state.account = "A";
                        break;

                    case 10:
                        if (excluded.has(q.id)) excluded.delete(q.id);
                        else excluded.add(q.id);
                        assert.equal(h.engine.setExcludedQuests("A", [...excluded]), true);
                        break;
                }
                await flush();
                for (let n = 0, count = 1 + pick(3); n < count; n++) await h.advance();
                if (!h.engine.isEngineRunning() && quests.some(q => !q.userStatus?.completedAt)) await h.start();
                const unsettled = h.starts.filter(w => !finished.has(w));
                const active = unsettled.filter(w => !w.signal?.aborted);
                const snapshot = h.engine.readSchedulerSnapshot();
                const rows = h.engine.readDashboard();
                assert.equal(new Set(unsettled.map(w => w.id)).size, unsettled.length, "unsettled generations overlap for a quest");
                for (const row of rows.filter(row => row.status === "RUNNING")) {
                    assert.ok(active.some(w => w.id === row.id), "RUNNING row lacks an active worker: " + row.id);
                }
                for (const lane of ["game", "video"] as const) {
                    const facts = snapshot.lanes[lane];
                    assert.ok(facts.running >= 0 && facts.waiting >= 0);
                    assert.ok(facts.limit === null ? facts.running === 0 : facts.running <= facts.limit, "lane exceeds its captured limit");
                    const actual = active.filter(w => (Number(w.id.slice(1)) % 2 ? "game" : "video") === lane);
                    // Quests of one game share a slot, a video has its own.
                    const slots = new Set(actual.map(w => lane === "game" ? appOf(w.id) : w.id));
                    assert.equal(slots.size, facts.running, "scheduler facts differ from active mocked workers");
                    if (lane === "game") {
                        assert.deepEqual(h.processes.map(game => game.id).sort(), [...slots].sort(), "processes differ from the games being played");
                    }
                }

                for (const id of excluded) {
                    assert.equal(h.engine.isQuestExcluded(id), true);
                    assert.ok(!active.some(w => w.id === id), "excluded generation remains active: " + id);
                }
                assert.deepEqual(h.requests, [], "stress must not issue network requests");
            }
        } catch (error) {
            throw new Error("seed " + seed + " trace " + trace.join(", "), { cause: error });
        } finally {
            h.state.account = "A";
            await h.dispose();
        }
    });
}
