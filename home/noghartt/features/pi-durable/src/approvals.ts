import type { Context } from "@earendil-works/chord/context";

export interface ApprovalRequest {
	readonly title: string;
	readonly message: string;
}

/** Shows a request and settles with the answer; resolves false when `signal` aborts first. */
export type Approver = (request: ApprovalRequest, signal: AbortSignal | undefined) => Promise<boolean>;

/** A question with more than two answers (/rewind: overwrite, keep, cancel). */
export interface ChoiceRequest extends ApprovalRequest {
	readonly choices: readonly { readonly value: string; readonly label: string; readonly description?: string }[];
}

/** Shows the choices and settles with the chosen value; undefined when dismissed or when `signal` aborts first. */
export type Chooser = (request: ChoiceRequest, signal: AbortSignal | undefined) => Promise<string | undefined>;

/**
 * Durable tools get no UI, so a tool that must ask the user goes through this bridge: the TUI registers the dialog once
 * it is up. Without one (before the TUI starts, or after it stops) every request is refused.
 */
export class Approvals {
	#approver: Approver | undefined;
	/** Told of every request a dialog is about to show (the Notification hook, `src/hooks.ts`). */
	onAsk: ((request: ApprovalRequest) => void) | undefined;
	#chooser: Chooser | undefined;

	/** Register the dialog (and the one for choices); returns its removal. */
	handle(approver: Approver, chooser?: Chooser): () => void {
		this.#approver = approver;
		this.#chooser = chooser;
		return () => {
			if (this.#approver !== approver) return;
			this.#approver = undefined;
			this.#chooser = undefined;
		};
	}

	get available(): boolean {
		return this.#approver !== undefined;
	}

	/** Whether `choose` can ask at all; a caller that must tell "nobody to ask" from "dismissed" checks first. */
	get canChoose(): boolean {
		return this.#chooser !== undefined;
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

	/** A choice among several answers; undefined, which callers treat as a refusal, without a dialog or when dismissed. */
	choose(request: ChoiceRequest, signal: AbortSignal | undefined): Promise<string | undefined> {
		if (this.#chooser === undefined || signal?.aborted) return Promise.resolve(undefined);
		this.onAsk?.(request);
		return this.#chooser(request, signal);
	}
}
