# Remote-SSH Deployment and Configuration

This guide explains how to keep the Jira Zephyr MCP running on Windows and let a Copilot Agent in a VS Code Remote-SSH session access it through an SSH reverse tunnel.

## Architecture

```text
Remote Copilot Agent
  -> remote 127.0.0.1:18765
  -> SSH RemoteForward tunnel
  -> Windows 127.0.0.1:3000/mcp
  -> Jira Cloud / Zephyr Squad Cloud
```

- The MCP HTTP service and Jira/Zephyr API credentials stay on Windows.
- The local VS Code UI extension starts and monitors the MCP HTTP service.
- Each Remote-SSH connection establishes the SSH tunnel. The tunnel is unavailable after the remote connection closes.
- The remote Copilot user configuration contains the MCP URL; the remote harness supplies a separate MCP bearer token.
- The HTTP service listens only on Windows `127.0.0.1`; do not bind it to a public address.

## 1. Prepare the Windows host

Ensure the MCP project directory contains:

- `jira-zephyr-mcp-server.js`
- `node_modules`
- `.env`

The `.env` file needs Jira and Zephyr credentials, plus the HTTP configuration:

```dotenv
JIRA_EMAIL=...
JIRA_API_TOKEN=...
USER_ACCOUNT_ID=...
ZEPHYR_ACCESS_KEY=...
ZEPHYR_SECRET_KEY=...
MCP_HTTP_TOKEN=<random-secret-at-least-32-bytes>
MCP_HTTP_PORT=3000
```

Generate a random token:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Do not put the token in a repository, synchronized settings, or chat. If it has been exposed, generate a new token and update both sides.

Install the VSIX built from `vscode-extension` in the **local Windows VS Code**. Confirm that it appears under **Local - Installed**, not only under the SSH host. Set the MCP project directory in local User Settings:

```json
"jiraZephyrMcpLocalHost.serverDirectory": "C:\\Users\\<WindowsUser>\\.copilot\\mcp\\zephyr"
```

After VS Code starts, the extension starts the HTTP MCP and monitors its health. When the VS Code extension host exits, the extension stops the MCP process it started. View logs in the Output panel under **Jira Zephyr MCP Local Host**.

Check local health:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

## 2. Configure the SSH reverse tunnel

Edit the Windows user's `%USERPROFILE%\.ssh\config`. Add the reverse forward and keepalive settings to each `Host` block that should access the MCP:

```sshconfig
Host 10.229.244.33
  HostName 10.229.244.33
  User root
  RemoteForward 127.0.0.1:18765 127.0.0.1:3000
  ServerAliveInterval 30
  ServerAliveCountMax 3
```

Repeat these settings in other SSH host blocks as needed. Keep the remote listener bound to `127.0.0.1`; do not use `0.0.0.0`. The remote SSH server must permit TCP forwarding.

After reconnecting with Remote-SSH, check from a remote terminal:

```bash
curl -fsS http://127.0.0.1:18765/health
```

The expected response is `{"status":"ok"}`. `/health` does not validate the bearer token; this check confirms only that the service and tunnel are reachable, not that MCP authentication or tool calls work.

## 3. Configure Copilot MCP on the remote host

Create or edit the native Copilot configuration for the **remote harness user**:

- `$COPILOT_HOME/mcp-config.json` if `COPILOT_HOME` is set
- Otherwise, `~/.copilot/mcp-config.json`

If the Remote-SSH Copilot harness runs as `root`, the default path is `/root/.copilot/mcp-config.json`. This is not VS Code `settings.json` or the legacy `.vscode/mcp.json`. Merge this server entry into any existing `mcpServers` object; do not overwrite other entries:

```json
{
  "mcpServers": {
    "jira-zephyr-mcp-server": {
      "type": "http",
      "url": "http://127.0.0.1:18765/mcp",
      "headers": {
        "Authorization": "Bearer ${JIRA_ZEPHYR_MCP_TOKEN}"
      }
    }
  }
}
```

Restrict configuration file permissions:

```bash
mkdir -p ~/.copilot
chmod 700 ~/.copilot
chmod 600 ~/.copilot/mcp-config.json
```

## 4. Provide the access token remotely

`${JIRA_ZEPHYR_MCP_TOKEN}` must resolve in the **remote Copilot harness process environment** and must match `MCP_HTTP_TOKEN` in the Windows `.env`. It is not a literal token value.

On a remote Linux host using Bash, one option is to store the token in a file readable only by the current user and source it from `~/.bashrc`:

```bash
mkdir -p ~/.config
chmod 700 ~/.config
nano ~/.config/jira-zephyr-mcp.env
```

File contents:

```bash
export JIRA_ZEPHYR_MCP_TOKEN='<same-random-token-as-Windows>'
```

Set its permissions:

```bash
chmod 600 ~/.config/jira-zephyr-mcp.env
```

Add this to `~/.bashrc`:

```bash
if [ -r "$HOME/.config/jira-zephyr-mcp.env" ]; then
  . "$HOME/.config/jira-zephyr-mcp.env"
fi
```

Place the loading block before any early `return` for non-interactive shells. Prefer an organization-approved secrets manager when available.

Seeing the variable in a VS Code terminal does not by itself prove that an already-running Copilot harness received it. After changing the environment, restart or recreate the Copilot harness session. If **Remote-SSH: Kill VS Code Server on Host...** is available, use it and reconnect. Otherwise, use the SSH host menu in Remote Explorer to find the VS Code Server stop/restart action, then reconnect. A successful MCP tool call from Copilot is the definitive check. Do not print the token in a terminal or chat.

## 5. End-to-end verification and troubleshooting

Verify in this order:

1. Windows: `http://127.0.0.1:3000/health` returns `ok`.
2. Remote terminal: `http://127.0.0.1:18765/health` returns `ok`.
3. Remote Copilot Agent: successfully lists and calls a Jira Zephyr MCP tool; prefer a read-only tool for the initial test.

Common causes:

- **Local health check fails:** Ensure the local VS Code UI extension is enabled, `serverDirectory` points to the right folder, and check the extension Output channel.
- **Windows works, remote health check fails:** Check that the SSH `Host` entry for the current connection has the correct `RemoteForward`, and that the SSH server permits forwarding.
- **Health check works, Copilot authentication fails:** Ensure the token exists in the remote harness environment and exactly matches Windows `MCP_HTTP_TOKEN`. `/health` does not test authentication.
- **Tools are missing or calls fail:** Check the `mcp-config.json` path and JSON format used by the remote harness, then restart the Copilot session.

This setup depends on Windows VS Code and the Remote-SSH connection remaining available. Closing VS Code or disconnecting SSH can make the MCP service or tunnel unavailable.
