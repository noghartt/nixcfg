import type { SessionDO } from "./session.ts";
import type { TriggerEvent } from "./types.ts";

declare global {
	namespace Cloudflare {
		interface Env {
			SESSIONS: DurableObjectNamespace<SessionDO>;
			TRIGGERS: Queue<TriggerEvent>;
			/** `faux` is the only mode the spike implements; real providers stay out until secrets are wired. */
			MODEL_MODE: string;
			/** Comma-separated, at most two, so a secret can rotate without dropping deliveries. */
			GITHUB_WEBHOOK_SECRETS: string;
			/** Bearer token for the session API; absent means the API answers 503 rather than running open. */
			API_TOKEN?: string;
			MAX_BODY_BYTES?: string;
		}
	}
}

export type Env = Cloudflare.Env;
