// How a session is named to people when it has no name of its own: pi-durable
// session IDs are `<timestamp>-<uuid>`, so the first 8 characters after the
// timestamp tell sessions apart, and the host says where it runs.

/** The session's name, or null when it has none (unset, empty or blank). */
export const sessionName = (name: string | null | undefined): string | null => {
  const trimmed = name?.trim()
  return trimmed === undefined || trimmed === "" ? null : trimmed
}

/** `e88ff038` for `1796171406415-e88ff038-2dbe-…`; other IDs keep their first 8 characters. */
export const shortSessionId = (sessionId: string): string => {
  const match = /^\d+-(.+)$/.exec(sessionId)
  return (match?.[1] ?? sessionId).slice(0, 8)
}

/** The session as people read it: its name, else `<short id>@<host>`. */
export const sessionLabel = (agent: { readonly sessionName: string | null; readonly sessionId: string; readonly host: string }): string =>
  sessionName(agent.sessionName) ?? `${shortSessionId(agent.sessionId)}@${agent.host}`
