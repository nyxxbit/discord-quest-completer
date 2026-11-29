/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

import assert from "node:assert/strict";
import test from "node:test";

import { isConfirmedDifferentAccount } from "../accountIdentity";

test("a transient unknown identity is not an account change", () => {
    assert.equal(isConfirmedDifferentAccount(null, "user-a"), false);
});

test("the same confirmed identity is not an account change", () => {
    assert.equal(isConfirmedDifferentAccount("user-a", "user-a"), false);
});

test("only a different confirmed identity is an account change", () => {
    assert.equal(isConfirmedDifferentAccount("user-b", "user-a"), true);
});
