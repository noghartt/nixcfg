// Rex's session-start text as the `rex` prompt section (src/rex.ts): its paragraph on naming the Rex session becomes
// one on naming this tab, with no "overrides the skill" aside (the rex skill says the same), and the rest of Rex's text
// stays; if Rex rewords the paragraph, ours is appended.

import assert from "node:assert/strict";
import { test } from "node:test";
import { nameTab, USE_REX } from "./rex.ts";

/** Rex 0.1's `rex __internal session-start --agent pi`, abridged around the paragraph that is swapped. */
const REX_TEXT = [
	"You're running in a Rex terminal.",
	"",
	"The rex skill (/skill:rex) provides instructions and",
	"examples for Rex tasks. If the skill isn't installed, run `rex skill show` to",
	"read the same guide.",
	"",
	"Name the session as part of handling the first request that identifies the work.",
	"Run `rex session rename <label>` without waiting for the user to ask and before",
	"loading the skill. Use two to four lowercase words joined by hyphens, such as",
	"`fix-login-redirect`. Name the task or project. Keep the existing label if it",
	"already describes the same work.",
].join("\n");

test("Rex's session naming becomes tab naming, without an override aside; a reworded text gets it appended", () => {
	const text = nameTab(REX_TEXT, "window:w1");
	assert.doesNotMatch(text, /rex session rename/u, "never the session");
	assert.match(text, /rex window rename -s "\$\{REX_SESSION:-\$REX_BLOCK\}" window:w1 <label>/u);
	assert.match(text, /never rename\s+the Rex session/u);
	assert.doesNotMatch(text, /overrides the rex skill/u, "the skill agrees: nothing to override");
	assert.match(text, /^You're running in a Rex terminal\./u);
	assert.match(text, /read the same guide\.\n\nName this tab/u, "in the paragraph's place");
	assert.ok(text.endsWith(USE_REX));
	const reworded = nameTab("You're running in a Rex terminal.\n\nLabel your session.", undefined);
	assert.match(reworded, /Label your session\.\n\nName this tab/u);
	assert.match(reworded, /<window_id from `rex whoami --json`>/u);
});
