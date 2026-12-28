/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * Run-owned scheduler lane. Discovery is independent of worker settlement.
 */

export interface ScheduledTask {
    run: () => Promise<void>;
    isActive: () => boolean;
}

export interface SchedulerLaneOptions {
    getLimit: () => number;
    isRunning: () => boolean;
    stagger: () => Promise<void>;
    onError: (error: unknown) => void;
    onBegin?: (limit: number) => void;
    onEnd?: () => void;
}

export const createSchedulerLane = ({ getLimit, isRunning, stagger, onError, onBegin = () => {}, onEnd = () => {} }: SchedulerLaneOptions) => {
    let pending: ScheduledTask[] = [];
    const executing = new Set<Promise<void>>();
    let pumping = false;
    let closed = false;
    let limit = 1;
    let laneActive = false;

    function endLane() {
        if (!laneActive) return;
        laneActive = false;
        onEnd();
    }

    function close() {
        if (closed) return;
        closed = true;
        pending = [];
        endLane();
    }

    function busy() {
        return !closed && (pumping || pending.length > 0 || executing.size > 0);
    }

    function kick() {
        if (closed || !isRunning()) { close(); return; }
        if (pumping) return;
        // A paused or cancelled queued generation may have been replaced since submission.
        pending = pending.filter(task => task.isActive());
        if (!pending.length || executing.size >= limit) {
            if (!busy()) endLane();
            return;
        }
        pumping = true;
        void pump().catch(onError).finally(() => {
            pumping = false;
            kick();
        });
    }

    async function pump() {
        while (!closed && isRunning() && pending.length && executing.size < limit) {
            const task = pending.shift();
            if (!task || !task.isActive()) continue;
            // Reserve a slot before invoking user code. Recheck liveness across the microtask.
            const work = Promise.resolve().then(() => {
                if (!closed && isRunning() && task.isActive()) return task.run();
            }).catch(onError).finally(() => {
                executing.delete(work);
                kick();
            });
            executing.add(work);
            // Preserve the existing startup stagger, including across separate submissions.
            await stagger();
        }
    }

    function submit(tasks: readonly ScheduledTask[]) {
        if (closed || !isRunning()) { close(); return; }
        for (const task of tasks) if (task.isActive()) pending.push(task);
        if (pending.length && !laneActive) {
            const configured = getLimit();
            limit = Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 1;
            laneActive = true;
            onBegin(limit);
        }
        kick();
    }

    return { submit, busy, close };
};
