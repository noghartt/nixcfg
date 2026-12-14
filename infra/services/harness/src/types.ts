/** A normalized event from any trigger source, as it travels on the `harness-triggers` queue. */
export type TriggerEvent = {
	source: "github";
	/** `<event>.<action>`, or `<event>` for events without an action. */
	type: string;
	/** The source's delivery ID, for logs only: its header is unsigned, so a replay can carry a fresh one. */
	deliveryId: string;
	/** Hex SHA-256 of the signed body: redeliveries and replays share it, so it keys deduplication. */
	bodyHash: string;
	receivedAt: string;
	payload: unknown;
};

/** How far the sender of a trigger is trusted: which allowlist admitted it, or none. */
export type Trust = "login" | "association" | "public";

export type StartInput = {
	routine: string;
	prompt: string;
	correlation: string;
	requestId: string;
	origin: { source: TriggerEvent["source"]; trust: Trust };
};

export type SessionMetadata = StartInput & { sessionId: string; createdAt: string };

export type SessionSnapshot = {
	metadata: SessionMetadata | undefined;
	status: "idle" | "working";
	lastAssistantText: string | undefined;
	entryCount: number;
	/** Start calls received, duplicates included: redeliveries and queue retries show here, not as runs. */
	starts: number;
};
