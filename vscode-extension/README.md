# Jira Zephyr MCP Local Host

This local VS Code UI extension starts the Jira Zephyr MCP in HTTP mode on the Windows machine, including when the active workspace is connected through Remote-SSH.

## Configure

1. Install the extension on the local Windows side of VS Code. Its manifest sets `extensionKind` to `ui`.
2. Set `jiraZephyrMcpLocalHost.serverDirectory` in local User Settings to the absolute MCP directory, for example:

   ```json
   "jiraZephyrMcpLocalHost.serverDirectory": "C:\\Users\\WWEI\\.copilot\\mcp\\zephyr"
   ```

3. Ensure that directory has `node_modules`, the server script, and a `.env` containing `MCP_HTTP_TOKEN` and the Jira/Zephyr credentials.
4. Open VS Code. The extension starts the server after startup, monitors its health, and restarts it if it exits.

The extension checks for an existing healthy server before starting one. Use **Jira Zephyr MCP: Start Local HTTP Server** or **Jira Zephyr MCP: Stop Local HTTP Server** from the Command Palette for manual control. Output is available from **View: Toggle Output** > **Jira Zephyr MCP Local Host**.

If multiple VS Code windows are open, a window that did not start the process will detect and start the server if the owning window closes and its process stops.

## Package and install

Open this directory as an extension project and press F5 to test in an Extension Development Host. To install it into the local VS Code profile, package this directory as a VSIX with `@vscode/vsce`, then run **Extensions: Install from VSIX...** in the local VS Code window. Do not install it only on the SSH remote.

## Remote-SSH MCP endpoint

Configure the remote Copilot harness to use:

```text
http://127.0.0.1:18765/mcp
```

The SSH host entry must forward remote port `18765` to local Windows port `3000`. If a different local port is configured, keep the extension port, SSH `RemoteForward` target, and server port consistent.
