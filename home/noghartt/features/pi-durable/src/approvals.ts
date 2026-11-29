import type { Context } from "@earendil-works/chord/context";

export interface ApprovalRequest {
	readonly title: string;
	readonly message: string;
}

/** Shows a request and settles with the answer; resolves false when `signal` aborts first. */
export type Approver = (request: ApprovalRequest, signal: AbortSignal | undefined) => Promise<boolean>;

/**
 * Durable tools get no UI, so a tool that must ask the user goes through this bridge: the TUI registers the dialog once
 * it is up. Without one (before the TUI starts, or after it stops) every request is refused.
 */
export class Approvals {
	#approver: Approver | undefined;
	/** Told of every request a dialog is about to show (the Notification hook, `src/hooks.ts`). */
	onAsk: ((request: ApprovalRequest) => void) | undefined;

	/** Register the dialog; returns its removal. */
	handle(approver: Approver): () => void {
		this.#approver = approver;
		return () => {
			if (this.#approver === approver) this.#approver = undefined;
		};
	}

	get available(): boolean {
		return this.#approver !== undefined;
	}

	request(request: ApprovalRequest, context: Context): Promise<boolean> {
		return this.ask(request, context.abortSignal);
	}

	/** As `request`, for callers outside a Durable task (the /btw tools) that hold only a signal. */
	ask(request: ApprovalRequest, signal: AbortSignal | undefined): Promise<boolean> {
		if (this.#approver === undefined || signal?.aborted) return Promise.resolve(false);
		this.onAsk?.(request);
		return this.#approver(request, signal);
	}
}
