/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * What the engine gets from Vencord and Discord's stores in the Electron client, provided on
 * Phoenix through Sunbird's plugin API. tools/build-phoenix.mjs points every Vencord import the
 * engine has at this file, so orion.ts, tasks.ts and index.tsx are bundled as they are.
 */

import { selectQuestTaskConfig, selectTaskFamily, taskEntries, taskForKey } from "../questConfig";
import type { FakeGame, Quest } from "../types";

declare const phoenix: any;

const HEARTBEAT_MS = 60_000;

export class Logger {
    debug = console.debug;
    info = console.info;
    warn = console.warn;
    error = console.error;
}
const logger = new Logger();

// ---- Flux --------------------------------------------------------------------------------

const handlers = new Map<string, Set<(event: any) => void>>();

export const FluxDispatcher = {
    subscribe(type: string, handler: (event: any) => void) {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)!.add(handler);
    },
    unsubscribe(type: string, handler: (event: any) => void) {
        handlers.get(type)?.delete(handler);
    },
    dispatch(event: { type: string; [key: string]: unknown; }) {
        for (const handler of [...handlers.get(event.type) ?? []]) {
            try { handler(event); } catch (e) { logger.error(`${event.type} handler failed:`, e); }
        }
    },
};

// ---- Quest list --------------------------------------------------------------------------

/** The API answers in snake_case and the engine reads the store's camelCase. Task keys such as PLAY_ON_DESKTOP keep their case. */
export function camelize(value: any): any {
    if (Array.isArray(value)) return value.map(camelize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()), camelize(v)]));
}

const QuestStore = {
    quests: new Map<string, Quest>(),
    questEnrollmentBlockedUntil: null as string | null,
    questAccessSuspendedUntil: null as string | null,
    getQuest(id: string) { return this.quests.get(id); },
};

/** Keep the store on what the server last said, whether Orion or Discord's own Quests page asked. */
function absorb(path: string, body: any): void {
    if (/^\/quests\/@me(\?|$)/.test(path) && Array.isArray(body?.quests)) {
        QuestStore.quests = new Map(body.quests.map((q: any) => [String(q.id), camelize(q)]));
        QuestStore.questEnrollmentBlockedUntil = body.quest_enrollment_blocked_until ?? null;
        QuestStore.questAccessSuspendedUntil = body.quest_access_suspended_until ?? null;
        FluxDispatcher.dispatch({ type: "QUESTS_FETCH_CURRENT_QUESTS_SUCCESS" });
        return;
    }
    const [, id, action] = path.match(/^\/quests\/(\d+)\/(enroll|heartbeat|video-progress)(\?|$)/) ?? [];
    const quest = QuestStore.quests.get(id);
    if (!quest || !body?.user_id) return;
    const enrolling = !quest.userStatus?.enrolledAt;
    // A new object, as the real store does: a worker holding the old one must not see it change.
    QuestStore.quests.set(id, { ...quest, userStatus: { ...quest.userStatus, ...camelize(body) } });
    if (action === "enroll" && enrolling) FluxDispatcher.dispatch({ type: "QUESTS_ENROLL_SUCCESS", enrolledQuestUserStatus: camelize(body) });
}

// ---- HTTP --------------------------------------------------------------------------------

async function request(method: "get" | "post" | "delete", { url, body }: { url: string; body?: object; }) {
    const res = await (method === "post" ? phoenix.discord.post(url, body) : phoenix.discord[method](url));
    let parsed: any = null;
    try { parsed = res.json(); } catch { /* an empty reply */ }
    // The engine reads failures the way RestAPI throws them.
    if (!res.ok) throw { status: res.status, body: parsed, message: parsed?.message ?? `HTTP ${res.status}` };
    absorb(url, parsed);
    return { ok: true, status: res.status, body: parsed };
}

export const RestAPI = {
    get: (options: { url: string; }) => request("get", options),
    post: (options: { url: string; body?: object; }) => request("post", options),
    del: (options: { url: string; }) => request("delete", options),
};

let privateChannels: Array<{ id: string; }> = [];

export async function refreshQuests(): Promise<void> {
    await RestAPI.get({ url: "/quests/@me" });
    // Only activity quests need it: their heartbeat names a voice channel, and a DM is the first choice.
    privateChannels = await RestAPI.get({ url: "/users/@me/channels" }).then(res => res.body ?? [], () => []);
}

// ---- Games -------------------------------------------------------------------------------

/*
 * In Electron the engine puts a game in RunningGameStore and Discord sends that game's quest
 * heartbeats. Phoenix has no store to put it in, so this sends the same request on the same minute.
 */
const beating = new Map<string, FakeGame>();

function isPlayedBy(quest: Quest, game: FakeGame): boolean {
    const config = selectQuestTaskConfig(quest.config);
    const family = selectTaskFamily(taskEntries(config?.tasks).map(([key]) => key));
    if (family?.type !== "GAME" || !quest.userStatus?.enrolledAt || quest.userStatus.completedAt) return false;
    const appId = taskForKey(config, family.keyName)?.applications?.[0]?.id ?? quest.config?.application?.id;
    return String(appId) === String(game.id);
}

const sendBeat = (questId: string, game: FakeGame, terminal: boolean) => RestAPI.post({
    url: `/quests/${questId}/heartbeat`,
    body: { application_id: String(game.id), terminal, executable_path: game.exePath.split("/").slice(-2).join("/") },
});

async function beat(questId: string, game: FakeGame): Promise<void> {
    beating.set(questId, game);
    while (beating.get(questId) === game) {
        try {
            await sendBeat(questId, game, false);
            const userStatus = QuestStore.getQuest(questId)?.userStatus;
            if (userStatus?.completedAt) endBeats(questId);
            FluxDispatcher.dispatch({ type: "QUESTS_SEND_HEARTBEAT_SUCCESS", questId, userStatus });
        } catch (error) {
            FluxDispatcher.dispatch({ type: "QUESTS_SEND_HEARTBEAT_FAILURE", questId, error });
        }
        if (beating.get(questId) === game) await phoenix.sleep(HEARTBEAT_MS);
    }
}

/** Sent right away, not when the minute is up: by then the same quest may be running again. */
function endBeats(questId: string): void {
    const game = beating.get(questId)!;
    beating.delete(questId);
    sendBeat(questId, game, true).catch(e => logger.debug(`Final heartbeat failed: ${e?.message}`));
}

FluxDispatcher.subscribe("RUNNING_GAMES_CHANGE", ({ games }: { games: FakeGame[]; }) => {
    for (const [id, game] of beating) if (!games.includes(game)) endBeats(id);
    for (const game of games) {
        for (const quest of QuestStore.quests.values()) {
            if (!beating.has(quest.id) && isPlayedBy(quest, game)) void beat(quest.id, game);
        }
    }
});

// ---- Stores and modules the engine looks up by name --------------------------------------

const accountListeners = new Set<() => void>();
phoenix.onAccountSwitch(() => {
    QuestStore.quests = new Map();
    // Requests already go out as the new account, so the old one's games end without a last beat.
    beating.clear();
    for (const listener of [...accountListeners]) listener();
});

const stores: Record<string, unknown> = {
    QuestStore,
    RunningGameStore: { getRunningGames: () => [], getGameForPID: () => undefined },
    ChannelStore: { getSortedPrivateChannels: () => privateChannels },
    UserStore: {
        getCurrentUser: () => { const id = phoenix.here().userId; return id ? { id } : null; },
        addChangeListener: (listener: () => void) => accountListeners.add(listener),
        removeChangeListener: (listener: () => void) => accountListeners.delete(listener),
    },
};
export const findStore = (name: string) => stores[name];
export const find = () => undefined;
export const findByProps = () => undefined;

phoenix.discord.onResponse({ pathPrefix: "/quests/" }, (res: any) => { if (res.status < 300) absorb(res.path, res.json()); });

// ---- Settings ----------------------------------------------------------------------------

/** A list for every slider: Sunbird 0.8.9 takes the client down when one settings page holds two sliders or number fields. */
export const OptionType = { BOOLEAN: "switch", SLIDER: "select" } as const;
export const SettingsStore = { addChangeListener() { }, removeChangeListener() { } };

/** Settings with nothing to act on here: Phoenix shows no game status, plays no sound, and has no achievement support yet. */
const FIXED = { hideActivity: false, playSessionTail: 0, playSound: false, achievementBypass: false };

export function definePluginSettings(schema: Record<string, any>) {
    const shown = Object.entries(schema).filter(([key]) => !(key in FIXED));
    const chosen = phoenix.settings.define(Object.fromEntries(shown.map(([key, s]) => [key, {
        type: s.type,
        title: key.replace(/^./, c => c.toUpperCase()).replace(/([a-z])([A-Z])/g, "$1 $2"),
        description: s.description,
        default: s.markers ? String(s.default) : s.default,
        ...(s.onChange && { onChange: s.onChange }),
        ...(s.markers && { options: s.markers.map((value: number) => ({ value: String(value) })) }),
    }])));
    // Sunbird's object reads the user's current choice on every access, so it stays the source behind FIXED.
    const store = Object.assign(Object.create(chosen), FIXED);
    // A list reads back as text, which the engine would take for no limit set.
    for (const [key, s] of shown) if (s.markers) Object.defineProperty(store, key, { get: () => Number(chosen[key]) });
    return { pluginName: "OrionQuests", store };
}

export const get = async (key: string) => phoenix.storage.get(key);
export const set = async (key: string, value: unknown) => phoenix.storage.set(key, value);
export const del = async (key: string) => phoenix.storage.delete(key);
export const getUserSettingLazy = () => undefined;

// ---- Commands ----------------------------------------------------------------------------

export const ApplicationCommandInputType = { BUILT_IN: 0 };
export const ApplicationCommandOptionType = { STRING: "text" };

/** Not the command's own reply(): on desktop that is a notice with no Markdown, gone before a status list is read. */
export const sendBotMessage = (channelId: string, { content }: { content: string; }) =>
    phoenix.messages.addLocal(channelId, content, { author: "Orion", guildId: phoenix.here().guildId });

export default <T>(plugin: T): T => plugin;
