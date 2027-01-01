// Structural types for what this plugin uses from the OpenCode server, verified on 2.6.7 with an isolated
// server. Nothing here imports the SDK, so the logic and its tests run without it.

/** A log sink. It receives a message and plain fields; never secrets, never a session id. */
export type PluginLogger = (message: string, fields?: Record<string, unknown>) => void

/** The event the `context` session hook receives before each agent-loop model request. */
export interface ContextEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: { providerID: string; id: string; variant?: string }
  system: unknown[]
  messages: unknown[]
  tools?: Record<string, unknown>
  options?: Record<string, unknown>
}

export interface ModelLimit {
  context?: number
  input?: number
  output?: number
}

export interface ModelInfoLike {
  id?: string
  modelID?: string
  providerID: string
  name?: string
  limit?: ModelLimit
}

/** `ctx.model.list` returns `{ location, data }` on 2.6.7; an array is accepted too. */
export type ModelListResult = unknown

export interface SessionTokens {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export interface SessionInfoLike {
  id?: string
  title?: string
  /** `busy` is the last run's start and stays after it; `idle` is set when the run ended (the later one wins). */
  time?: { created?: number; updated?: number; busy?: number; idle?: number; archived?: number | null }
  location?: { directory?: string }
  model?: { providerID?: string; id?: string; variant?: string }
  /** Free-form session metadata; this plugin reads its own `opencode.session-handoff` record (rotatedTo). */
  metadata?: Record<string, unknown>
}

/** The part of the session client this plugin calls. */
export interface SessionClient {
  get(input: { sessionID: string }): Promise<SessionInfoLike>
  update(input: { sessionID: string; archived?: boolean | null; title?: string }): Promise<void>
  instructions: {
    entry: {
      put(input: { sessionID: string; key: string; value: string }): Promise<void>
      remove(input: { sessionID: string; key: string }): Promise<void>
      list(input: { sessionID: string }): Promise<Array<{ key: string; value: string }>>
    }
  }
}

export interface ModelClient {
  list(input?: { types?: string[] }): Promise<ModelListResult>
}

export interface ToolExecutorContext {
  sessionID?: string
  agent?: string
  messageID?: string
  signal?: AbortSignal
}

export interface ToolDefinition {
  name: string
  description: string
  input: Record<string, unknown>
  options: { codemode: boolean }
  execute: (input: unknown, context: ToolExecutorContext) => Promise<{ content: string }>
}

export interface Registration {
  dispose(): Promise<void>
}

export interface ToolEditor {
  add(tool: ToolDefinition): void
}

/** An event from `ctx.event.subscribe`, narrowed to the fields this plugin reads. */
export interface ServerEvent {
  type: string
  data?: Record<string, unknown>
}

export interface EventClient {
  subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<ServerEvent>
}

export interface PluginStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<unknown>
}

export interface AutomationLike {
  id?: string
  name?: string
  sessionID?: string
  directory?: string
  status?: string
}

/** `ctx.experimental.automation` on 2.6.7: `create`, `list` and `delete`; there is no `update`. */
export interface AutomationClient {
  list(): Promise<unknown>
}

/** The file system and path functions, injectable for tests. */
export interface HandoffFs {
  mkdir(path: string, options: { recursive: true; mode?: number }): Promise<unknown>
  writeFile(path: string, data: string, options?: { mode?: number }): Promise<unknown>
  rename(oldPath: string, newPath: string): Promise<unknown>
  /** Removes the temporary file when the rename fails; optional, so older call sites keep working. */
  unlink?(path: string): Promise<unknown>
  readFile(path: string): Promise<string>
  stat(path: string): Promise<{ isFile(): boolean; size?: number; mtimeMs?: number }>
  /** Lists `outDir`; optional, so a handoff written before a restart is only rediscovered when it is there. */
  readdir?(path: string): Promise<string[]>
}
export interface HandoffPath {
  join(...parts: string[]): string
  resolve(path: string): string
  dirname(path: string): string
  basename(path: string): string
  sep: string
  isAbsolute(path: string): boolean
}

export interface HandoffDeps {
  fs: HandoffFs
  path: HandoffPath
  now(): Date
}
