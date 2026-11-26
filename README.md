# Zephyr Squad MCP

This MCP server connects Jira Cloud and Zephyr Squad Cloud. It uses Jira REST API for Jira issues and Zephyr Squad REST API for cycles, executions, and test steps. It is for **Zephyr Squad**, not Zephyr Scale.

## Requirements

- Node.js compatible with `@modelcontextprotocol/sdk` (Node.js 18+ recommended)
- Jira Cloud access to `cloud-cs.atlassian.net`
- Zephyr Squad Cloud API credentials

Install dependencies:

```powershell
npm install
```

## Configuration

Create a `.env` file beside `jira-zephyr-mcp-server.js`:

```dotenv
JIRA_EMAIL=your-jira-email
JIRA_API_TOKEN=your-jira-api-token
USER_ACCOUNT_ID=your-atlassian-account-id
ZEPHYR_ACCESS_KEY=your-zephyr-access-key
ZEPHYR_SECRET_KEY=your-zephyr-secret-key
# Required only when using HTTP mode; generate a random value of at least 32 bytes.
MCP_HTTP_TOKEN=replace-with-a-random-secret-at-least-32-bytes
# Optional HTTP port; defaults to 3000.
MCP_HTTP_PORT=3000
```

The server reads `.env` automatically. Environment variables take precedence over values in `.env`. Do not commit credentials; `.env` is ignored by Git.

All content written to Jira—summaries, descriptions, comments, and test steps—must be in English. The server does not translate or validate language.

## Running

Run the server using stdio:

```powershell
node jira-zephyr-mcp-server.js
```

Register it in the MCP host as a stdio server with `node` as the command and the absolute path to `jira-zephyr-mcp-server.js` as its argument. The MCP host should restart the server after code or configuration changes.

### HTTP mode for Remote-SSH

HTTP mode uses MCP Streamable HTTP, requires `MCP_HTTP_TOKEN`, and listens only on `127.0.0.1`. Generate a token and keep it in the local `.env` file:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Set `MCP_TRANSPORT` for the process and start the server:

```powershell
$env:MCP_TRANSPORT = "http"
node jira-zephyr-mcp-server.js
```

For automatic startup inside VS Code on Windows, install the companion local UI extension in [vscode-extension](./vscode-extension/README.md). It starts the HTTP server after VS Code startup and monitors/restarts it while the extension host is active. This also works with a Remote-SSH workspace because the extension runs on the UI side.

For each Remote-SSH host that should reach this Windows server, add a reverse forward to that host's entry in `%USERPROFILE%\.ssh\config`:

```sshconfig
RemoteForward 127.0.0.1:18765 127.0.0.1:3000
ServerAliveInterval 30
ServerAliveCountMax 3
```

The SSH connection creates the tunnel and restores it when VS Code reconnects. The remote MCP client uses `http://127.0.0.1:18765/mcp`. Configure it in the remote Copilot user's `mcp-config.json`:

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

Set `JIRA_ZEPHYR_MCP_TOKEN` on the remote harness host to the same token configured as `MCP_HTTP_TOKEN` in the Windows `.env`. Keep the tunnel bound to loopback; do not expose the HTTP listener to the public network. The remote SSH server must allow remote TCP forwarding.

For the complete Windows UI extension, SSH tunnel, remote Copilot configuration, token setup, and troubleshooting procedure, see [Remote-SSH deployment guide](./REMOTE-SSH-SETUP.md).

### GitHub Copilot in VS Code

Add the server to your workspace's `.vscode/mcp.json` (create the file if needed):

```json
{
  "servers": {
    "jira-zephyr-mcp-server": {
      "type": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\zephyr\\jira-zephyr-mcp-server.js"]
    }
  }
}
```

Replace the example argument with the absolute path to this repository's `jira-zephyr-mcp-server.js`. In JSON, Windows path separators must be escaped as `\\`. The server loads credentials from the `.env` file beside the script, so they do not need to be added to `mcp.json`. After saving, start the server from the MCP servers view or reload the VS Code window; then select the tools when using GitHub Copilot in Agent mode.

## Available tools

| Tool | Purpose | Required inputs |
|---|---|---|
| `query_jira_test_issues` | List Jira issues of type `Test` in a project with their Jira statuses. | `projectKey` |
| `query_jira_active_sprint_tests` | List `Test` issues in a named active sprint. | `sprintName`; optional `projectKey` |
| `query_jira_story_test_cases` | List `Test` issues linked to a Story. | `storyKey` |
| `query_jira_story` | Read a Story's summary, description, status, priority, assignee, and linked issues. | `storyKey` |
| `create_jira_zephyr_test_case` | Create a Jira `Test`, link it to a Story, and create its Zephyr Squad test steps. | `storyKey`, `summary`, `description`, `testSteps` |
| `query_zephyr_test_steps` | List a Jira Test's Zephyr steps, including their IDs. | `issueKey` |
| `update_zephyr_test_step` | Replace an existing Zephyr step's action, data, and expected result. | `issueKey`, `stepId`, `step`, `data`, `expectedResult` |
| `delete_zephyr_test_step` | Delete a Zephyr step from a Jira Test. | `issueKey`, `stepId` |
| `create_zephyr_cycle_with_story_tests` | Create a cycle in a version and add all Story-linked tests as unexecuted executions. | `projectKey`, `versionId`, `cycleName`, `storyKey` |
| `update_jira_test_status` | Transition Jira `Test` issues to a status available in their workflow. | `issueKeys`, `targetStatus` |
| `query_zephyr_executions` | List test execution statuses in a cycle. `versionId` can be supplied to narrow the lookup. | `projectKey`, `cycleName` |
| `update_zephyr_executions` | Update executions in a cycle. | `projectKey`, `cycleName`, `issueKeys`, `status` |

Zephyr execution status values are `pass`, `fail`, `wip`, `blocked`, and `unexecuted`.

## Tool schemas and authoring templates

Every tool publishes an `inputSchema` through the MCP `tools/list` method. MCP clients and agents should use those live schemas as the machine-readable contract; the server source is the source of truth. For example, the creation tool accepts:

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "storyKey": {
      "type": "string",
      "minLength": 1,
      "pattern": "^[A-Za-z][A-Za-z0-9_]*-\\d+$"
    },
    "summary": {
      "type": "string",
      "minLength": 1
    },
    "description": {
      "type": "string",
      "minLength": 1
    },
    "testSteps": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "step": { "type": "string", "minLength": 1 },
          "data": { "type": "string" },
          "expectedResult": { "type": "string", "minLength": 1 }
        },
        "required": ["step", "expectedResult"]
      }
    }
  },
  "required": ["storyKey", "summary", "description", "testSteps"]
}
```

### Jira Test format

The creation tool sets the Jira issue type to `Test`, derives the project from the Story, and links the new issue to that Story. Supply a concise summary and a plain-text description; the server converts each description line into a Jira paragraph. The sections below are suggestions only: include or omit them as appropriate.

```text
Summary: [<feature or area>] <behavior being verified>

Description:
Objective: <what this test verifies>
Preconditions:
- <required setup or account state>
Notes:
- <relevant scope, constraints, or cleanup>
```

Keep step-by-step actions and their expected results in `testSteps`, rather than burying them in the description. The Jira description is a plain string, not Atlassian Document Format; the server constructs the Jira document payload.

### Zephyr Squad test details steps

Provide steps in execution order. Each step should describe one action and a result that can be observed. `data` is optional and may be an empty string. The MCP field `expectedResult` is sent to Zephyr Squad as its `result` field.

```json
{
  "testSteps": [
    {
      "step": "<one action to perform>",
      "data": "<input values or setup for this action>",
      "expectedResult": "<observable expected outcome>"
    },
    {
      "step": "<next action to perform>",
      "data": "",
      "expectedResult": "<observable expected outcome>"
    }
  ]
}
```

The creation tool returns Zephyr step outcomes under `zephyrTestDetails`:

```json
{
  "zephyrTestDetails": {
    "stepCount": 1,
    "steps": [
      {
        "index": 1,
        "id": "<Zephyr step ID>",
        "success": true
      }
    ]
  }
}
```

## Creating a Jira Test with Zephyr steps

A Zephyr Squad test case consists of a Jira issue of type `Test` and Zephyr test-step records. The creation tool:

1. Confirms the Story exists and determines its project.
2. Creates a Jira `Test` issue with the supplied summary and description.
3. Links the new test to the Story using the Jira `Test Case` issue-link type.
4. Creates each Zephyr step with `step`, optional `data`, and `expectedResult` (mapped to Zephyr's `result` field).

At least one step is required. Example tool input:

```json
{
  "storyKey": "CTV-41931",
  "summary": "Verify Scaled Tile search",
  "description": "Verify that an operator can search for Scaled Tiles.",
  "testSteps": [
    {
      "step": "Open the Scaled Tile search UI and enter a known search value.",
      "data": "Use a value present in the test dataset.",
      "expectedResult": "Only matching Scaled Tiles are displayed."
    }
  ]
}
```

The creation operation spans Jira and Zephyr and is not transactional. If linking or step creation fails after the Jira issue is created, the result includes the issue key and per-step outcomes. Inspect that result before retrying to avoid duplicate issues or steps.

## Updating an existing Zephyr step

First call `query_zephyr_test_steps` with the Jira Test issue key to get its Zephyr step IDs and current values. Then call `update_zephyr_test_step` with the issue key, the selected `stepId`, and the complete replacement values for `step`, `data`, and `expectedResult`. Supply an empty string for `data` when the step has no test data. The tool verifies that the Jira issue is a `Test` before sending the Zephyr update.

To delete a step, call `delete_zephyr_test_step` with the Jira Test issue key and step ID. This deletes only the Zephyr step, not the Jira issue.

## API behavior

- Jira issue search uses Jira REST API v3 and cursor pagination.
- Zephyr Squad requests use JWT/QSH authentication.
- HTTP requests use the `/connect/public/rest/api/1.0` base path; QSH canonicalization removes the gateway's `/connect` prefix.
- Cycle lookup uses the project and `versionId`; execution search pages at 50 records per request.
- Zephyr API errors are returned explicitly by MCP tools.

## Validation

Check JavaScript syntax with:

```powershell
node --check jira-zephyr-mcp-server.js
```
