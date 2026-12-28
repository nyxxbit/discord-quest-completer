/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests userscript <-> plugin parity.
 *
 * index.js is the standalone userscript and carries its own copy of the pure helpers that the
 * plugin keeps in the tested .ts modules. Nothing imports index.js, so that copy has no
 * regression net and can drift from the .ts the rest of the suite proves. This harness reads the
 * real function bodies straight out of index.js and runs them against the plugin's real
 * functions over one shared corpus, so a drift on either side fails here instead of reaching a
 * user.
 *
 * Run from a Vencord checkout:
 * pnpm exec tsx --test src/userplugins/discord-quest-completer/tests/parity.userscript.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createGameSession, type GameSeat } from "../gameSession";
import { isQuestExpired, recordOutcome as tsRecordOutcome, summarizeRun as tsSummarizeRun } from "../questConfig";
import { isPremiumFeatureModule, questOrbReward } from "../questRewards";
import { createSchedulerLane, type SchedulerLaneOptions } from "../schedulerLane";
import type { FakeGame, QuestOutcome } from "../types";

const SRC = readFileSync(fileURLToPath(new URL("../index.js", import.meta.url)), "utf8");

/**
 * Read one balanced expression out of the source starting at `start`, skipping string and
 * comment contents so brackets inside them do not throw the depth off. Stops at the first
 * top-level `;`. Good enough for the plain arrow helpers extracted below (no regex literals).
 */
function readBalanced(src: string, start: number): string {
    let i = start, depth = 0, started = false, inStr: string | null = null, out = "";
    while (i < src.length) {
        const c = src[i], n = src[i + 1];
        if (!inStr && c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") out += src[i++]; continue; }
        if (!inStr && c === "/" && n === "*") {
            out += "/*"; i += 2;
            while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) out += src[i++];
            out += "*/"; i += 2; continue;
        }
        out += c;
        if (inStr) { if (c === inStr && src[i - 1] !== "\\") inStr = null; i++; continue; }
        if (c === '"' || c === "'" || c === "`") { inStr = c; i++; continue; }
        if (c === "(" || c === "{" || c === "[") { depth++; started = true; }
        else if (c === ")" || c === "}" || c === "]") depth--;
        else if (c === ";" && depth === 0 && started) break;
        i++;
    }
    return out;
}

/** The source text of a `const <name> = ...;` arrow in index.js, as written. */
function body(name: string): string {
    const marker = `const ${name} = `;
    const idx = SRC.indexOf(marker);
    assert.notEqual(idx, -1, `parity: '${name}' not found in index.js (did the userscript change shape?)`);
    return readBalanced(SRC, idx + marker.length).replace(/;\s*$/, "");
}

// Materialise the real userscript helpers as a CommonJS module and require them synchronously,
// so each body runs exactly as written in index.js with no eval, and no top-level await (which
// this suite transpiles to CJS, where it is invalid). notExpired reads the IIFE's Mods global, so
// it comes back as a factory that takes the Mods to run against.
const modPath = join(mkdtempSync(join(tmpdir(), "orion-parity-")), "helpers.cjs");
writeFileSync(modPath, [
    `const isPremiumFeatureModule = ${body("isPremiumFeatureModule")};`,
    `const findPremiumFeatures = ${body("findPremiumFeatures")};`,
    "module.exports = {",
    "    isPremiumFeatureModule, findPremiumFeatures,",
    `    eligibilityWith: Mods => (${body("canUseMoreQuestOrbs")}),`,
    `    notExpiredWith: Mods => (${body("notExpired")}),`,
    `    orbReward: ${body("orbReward")},`,
    `    recordOutcome: ${body("recordOutcome")},`,
    `    summarizeRun: ${body("summarizeRun")},`,
    `    parseDiscordSaysErrorBody: ${body("parseDiscordSaysErrorBody")},`,
    `    createSchedulerLane: ${body("createSchedulerLane")},`,
    `    createGameSession: ${body("createGameSession")},`,
    "};",
].join("\n"));

const us = createRequire(import.meta.url)(modPath) as {
    isPremiumFeatureModule: typeof isPremiumFeatureModule;
    findPremiumFeatures: (cache: Record<string, any>) => any;
    eligibilityWith: (mods: any) => () => boolean;
    createSchedulerLane: typeof createSchedulerLane;
    createGameSession: typeof createGameSession;
    notExpiredWith: (mods: { QuestStore: any; }) => (q: any) => boolean;
    orbReward: (config: any) => { orbs: number; premium: number; } | null;
    recordOutcome: (m: Map<string, string>, id: string, o: string) => void;
    summarizeRun: (m: Map<string, string>, waiting?: number) => { finished: number; blocked: number; failed: number; line: string; playDone: boolean; };
    parseDiscordSaysErrorBody: (body: unknown) => any;
};

test("every pure helper we rely on still extracts from index.js", () => {
    for (const fn of [us.notExpiredWith, us.orbReward, us.recordOutcome, us.summarizeRun, us.parseDiscordSaysErrorBody]) assert.equal(typeof fn, "function");
});

test("userscript Discord Says wire contract carries quest_id and preserves JSON errors", () => {
    assert.ok(
        SRC.includes("JSON.stringify({ progress: t.target, quest_id: q.id })"),
        "userscript progress payload lost quest_id",
    );

    assert.ok(
        SRC.includes("if (status < 200 || status >= 300) throw { status, body };"),
        "DiscordNative transport stopped propagating non-2xx responses",
    );

    const parsed = us.parseDiscordSaysErrorBody(
        '{"status":"error","message":"quest_id missing in request body"}',
    );
    assert.deepEqual(parsed, { status: "error", message: "quest_id missing in request body" });
    assert.equal(us.parseDiscordSaysErrorBody("not-json"), "not-json");

    const alreadyParsed = { code: 50165, message: "age gated" };
    assert.equal(us.parseDiscordSaysErrorBody(alreadyParsed), alreadyParsed);
});

// ---- orbReward <-> questOrbReward -------------------------------------------------------------
// index.js returns { orbs, premium }; the .ts returns { orbs, premiumOrbs }. Same numbers.
const ORB_CORPUS: any[] = [
    {},
    { rewardsConfig: {} },
    { rewardsConfig: { rewards: [] } },
    { rewardsConfig: { rewards: [{ type: 1 }] } },
    { rewardsConfig: { rewards: [{ orbQuantity: 5 }] } },
    { rewardsConfig: { rewards: [{ orbQuantity: 5, premiumOrbQuantity: 7 }] } },
    { rewardsConfig: { rewards: [{ type: 1 }, { orbQuantity: 5 }, { orbQuantity: 3 }] } },
    { rewardsConfig: { rewards: [{ orbQuantity: 0 }, { orbQuantity: 4 }] } },
    { rewardsConfig: { rewards: [{ orbQuantity: -1 }] } },
];

test("orbReward agrees with questOrbReward on every reward shape", () => {
    for (const config of ORB_CORPUS) {
        const mine = us.orbReward(config);
        const ts = questOrbReward(config);
        if (ts === null) { assert.equal(mine, null, `expected null for ${JSON.stringify(config)}`); continue; }
        assert.ok(mine, `userscript returned null where plugin paid ${ts.orbs} for ${JSON.stringify(config)}`);
        assert.equal(mine!.orbs, ts.orbs, `orbs differ for ${JSON.stringify(config)}`);
        assert.equal(mine!.premium, ts.premiumOrbs, `premium differs for ${JSON.stringify(config)}`);
    }
});

// ---- premium reward display ---------------------------------------------------------------
test("premium module detection rejects translation proxies without reading message keys", () => {
    let reads = 0;
    const messages = new Proxy({}, {
        get(_target, key) {
            if (typeof key === "symbol") return undefined;
            reads++;
            return () => "translation";
        }
    });
    const tagged = {
        [Symbol.toStringTag]: "IntlMessagesProxy",
        canUseMoreQuestOrbs: () => "translation",
        canUseShopDiscounts: () => "translation",
    };
    const native = {
        get canUseMoreQuestOrbs() { return () => true; },
        canUseShopDiscounts: () => true,
    };
    for (const check of [isPremiumFeatureModule, us.isPremiumFeatureModule]) {
        assert.equal(check(messages), false);
        assert.equal(check(tagged), false);
        assert.equal(check(native), true);
        assert.equal(check({ canUseMoreQuestOrbs: true, canUseShopDiscounts: true }), false);
    }
    assert.equal(us.findPremiumFeatures({ a: { exports: { messages, tagged } }, b: { exports: { native } } }), native);
    assert.equal(reads, 0);
});

test("userscript reward display retries a late module and preserves explicit ineligibility", () => {
    const user = { premiumType: 2 };
    let eligible = true;
    const cache: Record<string, any> = {};
    let lookups = 0;
    const Mods = {
        UserStore: { getCurrentUser: () => user },
        FindPremium: () => { lookups++; return us.findPremiumFeatures(cache); },
    };
    const eligibility = us.eligibilityWith(Mods);
    assert.equal(eligibility(), false);
    cache.premium = { exports: { canUseMoreQuestOrbs: () => eligible, canUseShopDiscounts: () => true } };
    assert.equal(eligibility(), true);
    eligible = false;
    assert.equal(eligibility(), false);
    assert.equal(lookups, 2);
});

test("userscript reward display retries after a failed premium check", () => {
    let ready = false;
    const native = {
        canUseMoreQuestOrbs: () => {
            if (!ready) throw Error("not ready");
            return true;
        },
        canUseShopDiscounts: () => true,
    };
    let lookups = 0;
    const eligibility = us.eligibilityWith({
        UserStore: { getCurrentUser: () => ({}) },
        FindPremium: () => { lookups++; return native; },
    });
    assert.equal(eligibility(), false);
    ready = true;
    assert.equal(eligibility(), true);
    assert.equal(lookups, 2);
});

// ---- recordOutcome + summarizeRun <-> the .ts -------------------------------------------------
// 'filtered' is a plugin-only outcome (Orb-only setting); the userscript never records it, so the
// shared corpus stays within the outcomes both engines produce.
const OUTCOME_CORPUS: Array<Array<[string, QuestOutcome]>> = [
    [],
    [["a", "completed"]],
    [["a", "failed"]],
    [["a", "blocked"]],
    [["a", "completed"], ["b", "blocked"]],
    [["a", "completed"], ["b", "failed"], ["c", "completed"]],
    [["a", "blocked"], ["a", "completed"]],
    [["a", "completed"], ["a", "failed"]],
];

test("recordOutcome + summarizeRun agree with the plugin on counts, wording and the done sound", () => {
    for (const seq of OUTCOME_CORPUS) for (const waiting of [0, 2]) {
        const mine = new Map<string, string>();
        const ts = new Map<string, QuestOutcome>();
        for (const [id, o] of seq) { us.recordOutcome(mine, id, o); tsRecordOutcome(ts, id, o); }
        const a = us.summarizeRun(mine, waiting);
        const b = tsSummarizeRun(ts, waiting);
        const where = `${JSON.stringify(seq)} waiting=${waiting}`;
        assert.equal(a.finished, b.finished, `finished differ for ${where}`);
        assert.equal(a.blocked, b.blocked, `blocked differ for ${where}`);
        assert.equal(a.failed, b.failed, `failed differ for ${where}`);
        assert.equal(a.line, b.line, `line differs for ${where}`);
        assert.equal(a.playDone, b.playDone, `playDone differs for ${where}`);
    }
});

// ---- notExpired <-> isQuestExpired ------------------------------------------------------------
// Each store shape drives a different branch of both functions: Discord's own verdict either way,
// an accessor that throws (falls through to the timestamp), and no accessor at all.
const STORES: Array<{ label: string; store: any; }> = [
    { label: "no accessor", store: {} },
    { label: "Discord says expired", store: { isQuestExpired: () => true } },
    { label: "Discord says live", store: { isQuestExpired: () => false } },
    { label: "accessor throws", store: { isQuestExpired: () => { throw new Error("boom"); } } },
];

const QUESTS: Array<{ label: string; q: any; }> = [
    { label: "future date", q: { id: "1", config: { expiresAt: new Date(Date.now() + 864e5).toISOString() } } },
    { label: "past date", q: { id: "2", config: { expiresAt: new Date(Date.now() - 864e5).toISOString() } } },
    { label: "unparseable date", q: { id: "3", config: { expiresAt: "not a date" } } },
    { label: "no expiresAt", q: { id: "4", config: {} } },
    { label: "no config", q: { id: "5" } },
];

test("notExpired agrees with the plugin's isQuestExpired on every store and quest shape", () => {
    const mismatches: string[] = [];
    for (const { label: s, store } of STORES) {
        const notExpired = us.notExpiredWith({ QuestStore: store });
        for (const { label: l, q } of QUESTS) {
            const mine = notExpired(q), plugin = !isQuestExpired(store, q);
            if (mine !== plugin) mismatches.push(`${s} / ${l}: userscript live=${mine}, plugin live=${plugin}`);
        }
    }
    assert.deepEqual(mismatches, [], `userscript and plugin disagree on expiry:\n  ${mismatches.join("\n  ")}`);
});

// Execute the same scheduling regression against both actual implementations. Delayed workers
// and startup delays are controlled without real timers or network calls.
for (const [name, make] of [["plugin", createSchedulerLane], ["userscript", us.createSchedulerLane]] as const) {
    test(`${name}: new scans fill free slots while prior work is still pending`, async () => {
        const started: string[] = [];
        const ends: Array<() => void> = [];
        const errors: unknown[] = [];
        const options: SchedulerLaneOptions = {
            getLimit: () => 2,
            isRunning: () => true,
            stagger: async () => {},
            onError: error => errors.push(error),
        };
        const lane = make(options);
        const task = (id: string) => ({
            isActive: () => true,
            run: () => { started.push(id); return new Promise<void>(resolve => ends.push(resolve)); },
        });
        const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
        lane.submit([task("first")]);
        await flush();
        lane.submit([task("second"), task("third")]);
        await flush();
        assert.deepEqual(started, ["first", "second"]);
        ends[0]();
        await flush();
        assert.deepEqual(started, ["first", "second", "third"]);
        ends[1](); ends[2]();
        await flush();
        assert.equal(lane.busy(), false);
        assert.deepEqual(errors, []);
    });
}

// The session is what keeps one process up for several quests, so every way of losing or doubling
// that process is checked against both implementations.
for (const [name, make] of [["plugin", createGameSession], ["userscript", us.createGameSession]] as const) {
    const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
    function fixture() {
        const calls: string[] = [];
        const errors: unknown[] = [];
        const state = { running: true, ended: false };
        let loaded!: () => void;
        const session = make({
            load: () => { calls.push("load"); return new Promise(resolve => { loaded = () => resolve({ name: "game" } as FakeGame); }); },
            add: game => calls.push("add " + game.name),
            remove: game => calls.push("remove " + game.name),
            tail: () => 100,
            isRunning: () => state.running,
            onError: error => errors.push(error),
        });
        /** A quest that asks for the process as soon as it starts, unless it is still being accepted. */
        function join(accepted = true) {
            const quest = { active: true, started: false, seat: null as unknown as GameSeat, got: undefined as FakeGame | null | undefined, end: () => {}, fail: (_: Error) => {} };
            const open = () => quest.seat.open().then(game => { quest.got = game; });
            session.join({
                isActive: () => quest.active,
                run: seat => {
                    quest.started = true;
                    quest.seat = seat;
                    if (accepted) void open();
                    return new Promise<void>((resolve, reject) => { quest.end = resolve; quest.fail = reject; }).finally(() => { quest.active = false; });
                },
            });
            return Object.assign(quest, {
                open,
                /** Pause and Stop deactivate the quest first and give the seat up right after. */
                cancel: () => { quest.active = false; quest.seat.leave(); },
                complete: () => quest.seat.complete().then(quest.end),
            });
        }
        const run = () => { void session.run().then(() => { state.ended = true; }); };
        return { calls, errors, state, session, join, run, load: async () => { loaded(); await flush(); } };
    }

    test(`${name}: the quests of a game share one request and one process, and the last one out ends it`, async () => {
        const h = fixture();
        const a = h.join(), b = h.join();
        assert.equal(a.started, false, "nothing starts before the lane gives the session a slot");
        h.run();
        await h.load();
        assert.deepEqual(h.calls, ["load", "add game"]);
        assert.ok(a.got && a.got === b.got);
        a.end();
        await flush();
        assert.deepEqual(h.calls, ["load", "add game"]);
        assert.equal(h.state.ended, false);
        b.end();
        await flush();
        assert.deepEqual(h.calls, ["load", "add game", "remove game"]);
        assert.equal(h.state.ended, true);
        assert.equal(h.session.isActive(), false);
    });

    test(`${name}: a quest paused before the process is up does not take it from its sibling`, async () => {
        const h = fixture();
        const a = h.join(), b = h.join();
        h.run();
        a.cancel();
        await h.load();
        assert.deepEqual(h.calls, ["load", "add game"]);
        assert.ok(b.got);
        b.cancel();
        assert.deepEqual(h.calls, ["load", "add game", "remove game"], "cancelling drops the process at once");
    });

    test(`${name}: no process goes up when every quest was paused, or the run stopped, during the request`, async () => {
        for (const cancel of ["quests", "run"]) {
            const h = fixture();
            const a = h.join(), b = h.join();
            h.run();
            if (cancel === "run") h.state.running = false;
            else { a.cancel(); b.cancel(); }
            await h.load();
            assert.deepEqual(h.calls, ["load"], cancel);
            assert.equal(a.got, null, cancel);
        }
    });

    test(`${name}: a quest still being accepted keeps the process up, and has it announced again`, async () => {
        const h = fixture();
        const a = h.join(), late = h.join(false);
        h.run();
        await h.load();
        void a.complete();
        await flush();
        assert.equal(a.active, false);
        assert.deepEqual(h.calls, ["load", "add game"]);
        await late.open();
        assert.deepEqual(h.calls, ["load", "add game", "add game"], "Discord gives it no heartbeat otherwise");
        assert.ok(late.got);
    });

    test(`${name}: a quest that joins a running session starts at once`, async () => {
        const h = fixture();
        const a = h.join();
        h.run();
        await h.load();
        const b = h.join();
        assert.equal(b.started, true);
        a.end();
        await flush();
        assert.equal(h.state.ended, false);
        assert.equal(h.calls.includes("remove game"), false);
    });

    test(`${name}: the session has one tail, counted from its last completion`, async t => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const h = fixture();
        const a = h.join(), b = h.join();
        h.run();
        await h.load();
        void a.complete(); void b.complete();
        await flush();
        assert.deepEqual([a.active, b.active], [false, true], "of two that complete together, the last one waits");
        t.mock.timers.tick(90);
        const c = h.join();
        await flush();
        assert.equal(b.active, false, "nobody waits while the game is being played");
        t.mock.timers.tick(90);
        void c.complete();
        t.mock.timers.tick(99);
        await flush();
        assert.deepEqual(h.calls, ["load", "add game", "add game"]);
        assert.equal(h.state.ended, false, "the slot is taken until the tail is over");
        t.mock.timers.tick(1);
        await flush();
        assert.deepEqual(h.calls, ["load", "add game", "add game", "remove game"]);
        assert.equal(h.state.ended, true);
    });

    test(`${name}: Stop during the tail drops the process at once and lets the quest settle`, async t => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const h = fixture();
        const a = h.join();
        h.run();
        await h.load();
        let settled = false;
        void a.complete().then(() => { settled = true; });
        await flush();
        assert.equal(settled, false);
        a.cancel();
        assert.deepEqual(h.calls, ["load", "add game", "remove game"]);
        await flush();
        assert.equal(settled, true);
        assert.equal(h.state.ended, true);
    });

    test(`${name}: one quest failing is reported and leaves the others playing`, async () => {
        const h = fixture();
        const a = h.join(), b = h.join();
        h.run();
        await h.load();
        const error = Error("handler died");
        a.fail(error);
        await flush();
        assert.deepEqual(h.errors, [error]);
        assert.equal(h.calls.includes("remove game"), false);
        b.end();
        await flush();
        assert.equal(h.state.ended, true);
    });
}
