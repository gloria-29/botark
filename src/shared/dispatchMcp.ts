export const DISPATCH_MCP_CHANNEL = 'botark:dispatch-mcp'

export const DISPATCH_DOT_INSTRUCTION =
  'When I ask you to delegate to a BotArk/Grok agent, call delegate_task with only the current task content.'

export interface DispatchAgentTarget {
  accountId: string
  agentId: string
}

export interface DispatchGrokAgentOption {
  accountId: string
  agentId: string
  /** Canonical MCP `agent_id` exposed by `list_agents`. */
  id: string
  name: string
  description: string
  accountLabel: string
}

export interface DispatchMcpConfigView {
  allowedTargets: DispatchAgentTarget[]
  confirmEachTask: boolean
  hasToken: boolean
  tokenCreatedAtMs?: number
}

export interface DispatchMcpRuntimeView {
  running: boolean
  /** Public HTTPS MCP endpoint (https://….trycloudflare.com/mcp) when published. */
  mcpUrl?: string
  /** Loopback URL, kept in main-process diagnostics only when needed. */
  expiresAt?: number
  error?: string
}

export interface DispatchMcpStateView {
  config: DispatchMcpConfigView
  runtime: DispatchMcpRuntimeView
  /** Populated on `listAgents` for the allowlist picker in Settings. */
  agents?: DispatchGrokAgentOption[]
  /** Present only when the current process generated or revealed the session token. */
  token?: string
}

export type DispatchMcpRequest =
  | { op: 'getState' }
  | { op: 'listAgents' }
  | { op: 'setAllowlist'; targets: DispatchAgentTarget[] }
  | { op: 'setConfirmEachTask'; enabled: boolean }
  | { op: 'revealToken' }
  | { op: 'rotateToken' }
  | { op: 'start' }
  | { op: 'stop' }

export interface DispatchMcpBridge {
  request(request: DispatchMcpRequest): Promise<DispatchMcpStateView>
}
