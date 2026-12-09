# OpenAI Dot Protocol & API Reference (`chatgpt.com/dots`)

This document describes the authentication, REST endpoints, Server-Sent Events (SSE), and real-time WebSocket JSON-RPC 2.0 protocols used by **OpenAI Dot** (`chatgpt.com/dots`, internally codenamed **Calpico / Orbit / Aeon**) and implemented in BotArk's Dot adapter (`src/main/dot/dotClient.ts`, `src/main/dot/dotAuth.ts`).

---

## 1. Authentication & Credential Lifecycle

Dot shares the `chatgpt.com` identity layer and supports three authentication flows in BotArk:

### 1.1 OAuth 2.0 Authorization Code + PKCE
- **Authorization Endpoint**: `https://auth.openai.com/oauth/authorize`
- **Token Endpoint**: `https://auth.openai.com/oauth/token`
- **Client ID**: `app_EMoamEEZ73f0CkXaXp7hrann`
- **Scopes**: `openid profile email offline_access`
- **Refresh Grant**:
  ```json
  {
    "client_id": "app_EMoamEEZ73f0CkXaXp7hrann",
    "grant_type": "refresh_token",
    "refresh_token": "<RT>",
    "scope": "openid profile email"
  }
  ```
  Returns `{ "access_token", "refresh_token", "id_token", "expires_in" }`.
- **Failure handling**: a `400 invalid_grant` / `401` / `403` from `/oauth/token` means the refresh token is expired or revoked. BotArk treats this as `401`, fails fast without retrying the refresh, and stops background Celsius/polling loops until the user signs in again.

### 1.2 Interactive Web Session Extraction
- Users sign in via an isolated Electron `BrowserWindow` (`partition: persist:bothub-account-<accountId>`) at `https://chatgpt.com/dots`.
- Session endpoint: `GET https://chatgpt.com/api/auth/session`
  - Returns `{ "accessToken": "eyJ...", "user": { "id", "email", "name" }, "account": { "id", "planType" } }`.

### 1.3 Direct Token Import (`AT` / `RT`)
- Users can paste a single account or batch list of `access_token` (`eyJ...`), `refresh_token` (`rt_...`), or JSON credential objects (`{ access_token, refresh_token, account_id }`).
- BotArk refreshes proactively within 5 minutes of JWT `exp` and retries once on an API `401` using the stored `refresh_token`.

### 1.4 Required Request Headers
All `/backend-api/*` requests send:
- `Authorization: Bearer <access_token>`
- `chatgpt-account-id: <account_id>` (when operating under a specific workspace/account)
- `OAI-Device-Id: <uuid-v4>`
- `OAI-Language: en-US`
- `OAI-Client-Version: prod-<build_hash>`
- Browser-grade `User-Agent`, `Sec-Ch-Ua`, `Origin: https://chatgpt.com`, and `Referer: https://chatgpt.com/dots`.

---

## 2. Dot Profiles & Runtime (`/backend-api/tbo`)

Each Dot instance is an **Orbit/TBO profile** bound to a **Calpico messaging room** (`messagingRoomId`) and an active root thread (`activeRootThreadId`).

- **List profiles**: `GET /backend-api/tbo?limit=25`
  - `404` / `403` means the current plan does not include Dot.
- **Create profile**: `POST /backend-api/tbo`
  - Payload: `{ "display_name": "Dot", "color"?, "create_thread": true, "create_additional": <hasExisting>, "should_initialize": true }`
- **Get / delete profile**: `GET /backend-api/tbo/{dotId}`, `DELETE /backend-api/tbo/{dotId}`
- **List threads**: `GET /backend-api/tbo/{dotId}/threads`
- **Pause / resume runtime (interrupt)**: `POST /backend-api/tbo/{dotId}/runtime/pause`, `POST /backend-api/tbo/{dotId}/runtime/resume`

---

## 3. Calpico Messaging Rooms (`/backend-api/messaging/rooms`)

### 3.1 History & Sending
- **List room messages**: `GET /backend-api/messaging/rooms/{roomId}/messages?limit=32&after=<messageId>`
  - The API enforces `limit <= 32` (HTTP `422` above 32).
- **Post a message**: `POST /backend-api/messaging/rooms/{roomId}/messages`
  - Payload: `{ "content": { "text": "...", "attachments": [...] }, "request_id": "<uuid>", "idempotency_token": "<uuid>" }`
  - Attachments are uploaded first via `POST /backend-api/files` (`{ file_name, file_size, use_case, timezone_offset_min }`) → `PUT <upload_url>` → `POST /backend-api/files/{fileId}/uploaded`, then referenced as `{ attachment_id, type: "file", file_id, file: { id, name, mime_type, size } }`.

### 3.2 Real-Time Delivery (Celsius WS + Room Live SSE)
Dot delivers room events over two realtime channels that BotArk maintains while a room is active:

1. **Room Live SSE**: `POST /backend-api/messaging/rooms/{roomId}/live` (`Accept: text/event-stream`)
   - Streams `calpico-room-live` / `calpico-message-add` events; BotArk refreshes this stream every 10 minutes.
2. **Celsius WebSocket**:
   - Discover URL via `GET /backend-api/celsius/ws/user` → `{ "websocket_url": "wss://..." }`.
   - On connect, send:
     ```json
     [
       { "command": { "type": "connect", "presence": { "type": "presence", "state": "foreground" } }, "id": 1 },
       { "command": { "type": "subscribe", "topic_id": "calpico-chatgpt-messaging" }, "id": 2 },
       { "command": { "type": "subscribe", "topic_id": "calpico-room-live:<roomId>" }, "id": 3 }
     ]
     ```
   - Client ping every 25s; reconnects use exponential backoff and stop on `401`.
   - **Adaptive fallback polling**: while Celsius WS is open and active, per-turn reply waiting (`sendAndWatchDotRoomReply`) stretches fallback history polling from 1.8s to 8s and reacts immediately to pushed messages/activity; if WS drops or goes silent (>45s), 1.8s polling resumes automatically.

---

## 4. Codex Cloud App-Server WebSocket (`wss://codex-cloud-backend.chatgpt.com/`)

Native Dot turns (`gpt-6-astra` / Sol / Luna / Terra models) and thread/quota queries use the Codex App-Server JSON-RPC 2.0 WebSocket:

- **Endpoint**: `wss://codex-cloud-backend.chatgpt.com/`
- **WebSocket subprotocols**: `["codex-app-server", "codex-client.browser", "openai-bearer.<access_token>"]`
- **Handshake**: `initialize` (`{ clientInfo: { name: "chatgpt-web", ... }, capabilities: { experimentalApi: true } }`) → `initialized` notification.
- **RPC methods used**:
  - `thread/start`, `thread/resume`, `thread/read` (busy status / goal)
  - `thread/goal/get`, `thread/goal/set`, `thread/goal/clear`
  - `turn/start` (`{ threadId, input: [{ type: "text", text }], model, effort, serviceTier: "fast" }`), `turn/interrupt`
  - `account/rateLimits/read`, `model/list`
- **Turn notifications**:
  - `turn/started` → `item/started` / `item/agentMessage/delta` / `item/completed` → `turn/completed`
  - `turn/completed` carries `params.turn.status` (`completed` | `failed` | `interrupted`) and optional `params.turn.error`; `error` notifications with `willRetry: false` are terminal failures. BotArk surfaces these errors instead of resolving an empty reply.

---

## 5. Dynamic Pages (`/backend-api/pages`), Files & Memories

- **Pages**: `POST /backend-api/pages` (`{ title, layout: "document" | "spatial" }`), `DELETE /backend-api/pages/{pageId}`
- **File Library**: `GET /backend-api/files/library/nodes?limit=25&include_pages=true`
- **File Download**: `GET /backend-api/files/download/{fileId}` → `{ download_url, file_name }` (follows signed redirects, refreshes on 401/403/404)
- **Global Memories**: `GET /backend-api/memories`

---

## 6. Subscription Quota & Cross-Account Memory Migration

### 6.1 Usage & Rate-Limit Windows
- Read via App-Server JSON-RPC `account/rateLimits/read` over `wss://codex-cloud-backend.chatgpt.com/`.

### 6.2 Cross-Account Memory Snapshot & Restore
BotArk supports migrating a Dot agent's state when switching or rotating OpenAI accounts (`exportDotMemorySnapshot` / `importDotMemorySnapshot`):
1. **Export**: collects `GET /backend-api/memories`, `thread/goal/get`, recent Calpico room messages, and (in `deep` mode) asks Dot in its room to compile a structured `# Dot 记忆快照` Markdown summary.
2. **Import**: restores the goal via `thread/goal/set` on the target account and posts a structured memory-injection turn into the target Dot's Calpico room.
