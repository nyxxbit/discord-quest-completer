/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * One play session of one game, shared by every quest of that game. The session takes the slot
 * in the game lane and owns the fake process; its quests only watch their own heartbeat.
 */

import type { FakeGame } from "./types";

/** A quest's place in the session the scheduler put it in. */
export interface GameSeat {
    /** The process Discord is shown, put up for the first quest that asks. Null when nobody needs it any more. */
    open: () => Promise<FakeGame | null>;
    /** For a quest that is done. The last one waits here while the game stays open a little longer. */
    complete: () => Promise<void>;
    /** The last quest out takes the process down. */
    leave: () => void;
}

export interface SessionQuest {
    isActive: () => boolean;
    run: (seat: GameSeat) => Promise<void>;
}

export interface GameSessionOptions {
    load: () => Promise<FakeGame>;
    add: (game: FakeGame) => void;
    remove: (game: FakeGame) => void;
    /** How long the game stays open after its last quest completes, in ms. */
    tail: (game: FakeGame) => number;
    isRunning: () => boolean;
    onError: (error: unknown) => void;
}

export type GameSession = ReturnType<typeof createGameSession>;

export const createGameSession = ({ load, add, remove, tail, isRunning, onError }: GameSessionOptions) => {
    const quests = new Set<SessionQuest>();
    let game: FakeGame | null = null;
    let opening: Promise<FakeGame | null> | null = null;
    let running = false;
    let endTail = () => {};
    let settle = () => {};
    const settled = new Promise<void>(resolve => { settle = resolve; });

    // A quest counts from the moment it joins, not from when it reaches the process. One still
    // being accepted keeps the process up while another finishes or is paused.
    const needed = (except?: SessionQuest) => [...quests].some(quest => quest !== except && quest.isActive());

    function open() {
        // Discord looks for quests to credit when the running games change, so a quest accepted
        // while the process is already up gets no heartbeat until the process is announced again.
        if (game) add(game);
        opening ??= load().then(loaded => {
            // Stopped, or every quest paused, while the metadata was on its way.
            if (!isRunning() || !needed()) return null;
            game = loaded;
            add(game);
            return game;
        });
        return opening;
    }

    function leave(quest: SessionQuest) {
        quests.delete(quest);
        if (!quests.size) settle();
        if (needed()) return;
        endTail();
        if (!game) return;
        const closing = game;
        game = null;
        remove(closing);
    }

    async function complete(quest: SessionQuest) {
        // Leaving in the same step keeps two that complete together from both counting on the other.
        if (needed(quest)) return leave(quest);
        const ms = game ? tail(game) : 0;
        if (ms > 0) await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, ms);
            endTail = () => { clearTimeout(timer); resolve(); };
        });
    }

    function start(quest: SessionQuest) {
        const seat = { open, complete: () => complete(quest), leave: () => leave(quest) };
        void quest.run(seat).finally(() => leave(quest)).catch(onError);
    }

    function join(quest: SessionQuest) {
        quests.add(quest);
        // The game is being played again, so the tail starts over when this quest completes.
        endTail();
        if (running) start(quest);
    }

    async function run() {
        running = true;
        quests.forEach(quest => start(quest));
        await settled;
    }

    return { join, run, isActive: () => needed() };
};
