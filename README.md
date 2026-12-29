# WeaveWeb

Local MCP server for the Figma Weave web app. It uses a persistent Chromium profile and Firebase refresh tokens, calls the same internal API as the web app (`https://api.weavy.ai/api/v1/...`), and can display generated images inline in chat.

## Features

- Generate images with Weave web models using free-plan credits.
- Quote model costs before running.
- Poll run status and output URLs.
- Display images inline through MCP image content.
- Multiple accounts with automatic rotation when credits are exhausted.
- Automatic Firebase access-token refresh.
- Optional persistent Chromium profile login fallback.

## Setup

```bash
npm install
```

Add to OpenCode config (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "servers": {
      "weave-web": {
        "type": "local",
        "command": ["node", "/absolute/path/to/WeaveWeb/server.js"]
      }
    }
  }
}
```

## Authentication

Weave web uses Firebase Auth. Log in to `https://app.weavy.ai`, open DevTools, then:

1. Application > IndexedDB > `firebaseLocalStorageDb`
2. Expand `firebaseLocalStorage`
3. Select key `firebase:authUser:...:[DEFAULT]`
4. Expand `value` > `stsTokenManager`
5. Copy `refreshToken`

Add the account through the MCP tool:

```json
{
  "name": "weave_add_account",
  "arguments": { "refresh_token": "AMf-vB..." }
}
```

Alternatively, import a fresh `Authorization: Bearer ...` token together with its refresh token using `weave_import_token`.

Credentials and the browser profile are stored under `~/.config/opencode/mcp/weave-web/` with mode `600` and are excluded by `.gitignore`.

## Tools

- `weave_status`
- `weave_login_start`
- `weave_login_complete`
- `weave_add_account`
- `weave_accounts`
- `weave_import_token`
- `weave_import_cookies`
- `weave_list_models`
- `weave_get_model_cost`
- `weave_run_model`
- `weave_get_model_run_output`
- `weave_cancel_model_run`
- `weave_api`
- `show_image`

## Multi-account rotation

Accounts are stored in `accounts.json` in account order.

- Requests start at the active account.
- If the API reports exhausted credits, that account is marked `exhausted: true`.
- The same request is retried on the next usable account.
- Later requests start from the new active account; exhausted accounts are skipped.
- Use `weave_accounts({ "action": "reset_exhausted" })` when credits reset.

## Security

- Never commit `accounts.json`, `session.json`, or the `profile/` directory.
- Refresh tokens are long-lived credentials equivalent to account access.
- The server blocks image downloads from local/private network addresses.

## Notes

- This uses the internal web app API, not the paid official Weave API. It can break when Weavy changes endpoints or error formats.
- Credit-exhaustion detection is heuristic: HTTP 402 or credit/quota messages.
- Free-plan credits and available models are controlled by Weave.
