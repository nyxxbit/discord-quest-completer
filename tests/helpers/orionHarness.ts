/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests regression harness. No Discord client or network calls.
 * The real orion.ts is loaded with controlled Vencord dependencies and fake task I/O.
 */
import { createRequire } from "node:module";

import { createGameSession, type GameSeat } from "../../gameSession";
import { isQuestExpired, selectTaskFamily, taskEntries } from "../../questConfig";
import type { TaskLifecycle } from "../../taskControl";
import type { FakeGame, Quest, TaskInfo } from "../../types";

type Engine = typeof import("../../orion");
type ExclusionEngine = Engine & {
    setExcludedQuests(accountId: string, ids: readonly string[], ownsLifecycle?: () => boolean): boolean;
    isQuestExcluded(id: string): boolean;
};
type Controlled = TaskInfo & { generation: number; };
type Worker = { id: string; generation: number; signal: AbortSignal | null; finish(): void; interrupt(): void; };
type FakeSleep = { ms: number; finish(): void; };
export function fakeQuest(id: string, lane: "game" | "video" = "video", enrolled = true, app = "app-" + id): Quest {
    const key = lane === "game" ? "PLAY_ON_DESKTOP" : "WATCH_VIDEO";
    return {
        id,
        config: { application: { id: app }, messages: { questName: id }, taskConfig: { tasks: { [key]: { target: 60 } } } },
        userStatus: enrolled ? { enrolledAt: "2026-01-01T00:00:00Z" } : {},
    };
}
export async function flush() {
    for (let n = 0; n < 80; n++) await Promise.resolve();
}
export function createOrionHarness(quests: Quest[] = []) {
    const req = createRequire(import.meta.url);
    const moduleImpl = req("node:module") as { _load: (name: string, parent: { filename?: string; } | null, main: boolean) => any; };
    const original = moduleImpl._load;
    const state = { account: "A" as string | null, suspended: false, blocked: false };
    const settings = { pluginName: "OrionQuests", store: {
        gameConcurrency: 2, videoConcurrency: 3, autoEnroll: false, orbQuestsOnly: false,
        tryToClaimReward: false, playSound: false, hideActivity: false,
    } };
    const store = {
        quests: new Map(quests.map(q => [q.id, q])),
        get isQuestAccessSuspended() { return state.suspended; },
        get questEnrollmentBlockedUntil() { return state.blocked ? new Date(Date.now() + 60000) : null; },
    };
    const accountListeners = new Set<() => void>();
    const userStore = {
        getCurrentUser: () => state.account ? { id: state.account } : null,
        addChangeListener: (listener: () => void) => { accountListeners.add(listener); },
        removeChangeListener: (listener: () => void) => { accountListeners.delete(listener); },
    };
    const sleepers: FakeSleep[] = [];
    const starts: Worker[] = [];
    const requests: string[] = [];
    const errors: unknown[][] = [];
    /** The game processes up right now. */
    const processes: FakeGame[] = [];
    const logs: { level: string; message: string; }[] = [];
    const runPromises: Promise<void>[] = [];
    class MockTaskRunner {
        skipped = new Set<string>();
        orbFilterSkipped = new Set<string>();
        constructor(_stores: unknown, _traffic: unknown, _patcher: unknown, _runtime: unknown,
            private callbacks: { onProgress(id: string, info: any): void; onComplete(q: Quest, t: TaskInfo): Promise<void>; },
            private life: TaskLifecycle) {}
        detectType(cfg: any, appId?: string) {
            const entries = taskEntries(cfg?.tasks);
            const family = selectTaskFamily(entries.map(([key]) => key));
            if (!family) return null;
            return { ...family, target: entries.find(([key]) => key === family.keyName)?.[1]?.target ?? 0, appId: appId ?? null };
        }
        activeQuests(all: Quest[]) {
            return all.filter(q => !q.userStatus?.completedAt && !isQuestExpired(store, q) && !this.skipped.has(q.id));
        }
        retryConsentSkipped() { return 0; }
        retryOrbFilterSkipped() { return 0; }
        async claimReward(id: string) { requests.push("claim:" + id); return {}; }
        failTask(q: Quest, _t: TaskInfo, reason: string) { throw Error(q.id + ": " + reason); }
        VIDEO(q: Quest, t: Controlled) { return this.run(q, t); }
        createSession(id: string | number, _name: string, isRunning: () => boolean) {
            return createGameSession({
                load: async () => ({ id }) as FakeGame,
                add: game => { if (!processes.includes(game)) processes.push(game); },
                remove: game => { processes.splice(processes.indexOf(game), 1); },
                tail: () => 0,
                isRunning,
                onError: error => errors.push([error]),
            });
        }
        async GAME(q: Quest, t: Controlled, seat: GameSeat) {
            if (!await seat.open() || !this.life.addCleanup(q.id, t.generation, seat.leave)) return;
            await this.run(q, t);
        }
        STREAM(q: Quest, t: Controlled) { return this.run(q, t); }
        ACTIVITY(q: Quest, t: Controlled) { return this.run(q, t); }
        ACHIEVEMENT(q: Quest, t: Controlled) { return this.run(q, t); }
        private async run(q: Quest, t: Controlled) {
            if (!this.life.isActive(q.id, t.generation)) return;
            const signal = this.life.signalFor(q.id, t.generation);
            this.callbacks.onProgress(q.id, { name: t.name, type: t.type, cur: 0, max: t.target, status: "RUNNING" });
            if (!this.life.isActive(q.id, t.generation)) return;
            await new Promise<void>(resolve => {
                let done = false;
                const settle = (complete: boolean) => {
                    if (done) return;
                    done = true;
                    if (complete && this.life.isActive(q.id, t.generation)) {
                        q.userStatus = { ...q.userStatus, completedAt: "2026-01-01T00:00:00Z" };
                        this.callbacks.onProgress(q.id, { name: t.name, type: t.type, cur: t.target, max: t.target, status: "COMPLETED" });
                    }
                    resolve();
                };
                starts.push({ id: q.id, generation: t.generation, signal, finish: () => settle(true), interrupt: () => settle(false) });
            });
        }
    }
    const noOp = () => {};
    const overrides: Record<string, unknown> = {
        "@api/Settings": { SettingsStore: { addChangeListener: noOp, removeChangeListener: noOp } },
        "@utils/Logger": { Logger: class {
            info = (message: string) => { logs.push({ level: "info", message }); };
            warn = noOp;
            debug = (message: string) => { logs.push({ level: "debug", message }); };
            error = (...args: unknown[]) => { errors.push(args); };
        } },
        "@webpack": { findStore: (name: string) => name === "QuestStore" ? store : name === "UserStore"
            ? userStore : {}, find: () => undefined, findByProps: () => ({}) },
        "@webpack/common": { FluxDispatcher: {}, RestAPI: {} },
        "./patcher": { Patcher: class { clean = noOp; syncPresenceSuppression = noOp; } },
        "./settings": { settings },
        "./tasks": { TaskRunner: MockTaskRunner },
        "./traffic": { isSkippableQuest: () => false, Traffic: class { async enqueue(path: string) { requests.push(path); } } },
        "./util": {
            debug: noOp, rnd: (min: number) => min, trafficMetadataSealed: () => null,
            sleep: (ms: number) => new Promise<void>(finish => sleepers.push({ ms, finish })),
        },
    };
    const globals = globalThis as any;
    const previousDesktop = globals.IS_DISCORD_DESKTOP;
    const previousVesktop = globals.IS_VESKTOP;
    const path = req.resolve("../../orion.ts");
    delete req.cache[path];
    let engine: ExclusionEngine;
    try {
        globals.IS_DISCORD_DESKTOP = true;
        globals.IS_VESKTOP = false;
        moduleImpl._load = function(name, parent, main) {
            if (parent?.filename === path && Object.hasOwn(overrides, name)) return overrides[name];
            return original.call(this, name, parent, main);
        };
        engine = req(path) as ExclusionEngine;
    } finally {
        moduleImpl._load = original;
        if (previousDesktop === undefined) delete globals.IS_DISCORD_DESKTOP;
        else globals.IS_DISCORD_DESKTOP = previousDesktop;
        if (previousVesktop === undefined) delete globals.IS_VESKTOP;
        else globals.IS_VESKTOP = previousVesktop;
    }
    function loadPlugin() {
        const pluginPath = req.resolve("../../index.tsx");
        delete req.cache[pluginPath];
        const mockImports: Record<string, unknown> = {
            "@api/Commands": { ApplicationCommandInputType: { BUILT_IN: 0 }, ApplicationCommandOptionType: { STRING: 3 }, sendBotMessage: noOp },
            "@utils/types": { __esModule: true, default: (plugin: unknown) => plugin },
            "./orion": engine,
            "./patcher": { repairSuppressedPresence: async () => {} },
            "./settings": { settings },
        };
        try {
            moduleImpl._load = function(name, parent, main) {
                if (parent?.filename === pluginPath && Object.hasOwn(mockImports, name)) return mockImports[name];
                return original.call(this, name, parent, main);
            };
            return req(pluginPath).default as {
                start(): void; stop(): void;
                setExcludedQuests(accountId: string, ids: readonly string[]): boolean;
                controlQuest(id: string, action: "pause" | "resume"): Promise<string>;
                controlAll(action: "pause" | "resume"): Promise<string>;
            };
        } finally {
            moduleImpl._load = original;
        }
    }
    const notifyAccount = () => { for (const listener of [...accountListeners]) listener(); };
    async function advance(ms?: number) {
        const ready = sleepers.filter(s => ms === undefined || s.ms === ms);
        for (const sleeper of ready) {
            sleepers.splice(sleepers.indexOf(sleeper), 1);
            sleeper.finish();
        }
        await flush();
    }
    async function start() {
        runPromises.push(engine.startOrion());
        await flush();
    }
    async function dispose() {
        engine.stopOrion();
        for (const worker of starts) worker.finish();
        for (let n = 0; n < 4; n++) await advance();
        await Promise.all(runPromises);
    }
    return { engine, state, store, settings: settings.store, starts, requests, errors, processes, logs, sleepers, advance, start, dispose, loadPlugin, notifyAccount };
}
