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

Create a `.env` file beside `zephyr-mcp-server.js`:

```dotenv
JIRA_EMAIL=your-jira-email
JIRA_API_TOKEN=your-jira-api-token
USER_ACCOUNT_ID=your-atlassian-account-id
ZEPHYR_ACCESS_KEY=your-zephyr-access-key
ZEPHYR_SECRET_KEY=your-zephyr-secret-key
```

The server reads `.env` automatically. Environment variables take precedence over values in `.env`. Do not commit credentials; `.env` is ignored by Git.

All content written to Jira—summaries, descriptions, comments, and test steps—must be in English. The server does not translate or validate language.

## Running

Run the server using stdio:

```powershell
node zephyr-mcp-server.js
```

Register it in the MCP host as a stdio server with `node` as the command and the absolute path to `zephyr-mcp-server.js` as its argument. The MCP host should restart the server after code or configuration changes.

### GitHub Copilot in VS Code

Add the server to your workspace's `.vscode/mcp.json` (create the file if needed):

```json
{
  "servers": {
    "zephyr": {
      "type": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\zephyr\\zephyr-mcp-server.js"]
    }
  }
}
```

Replace the example argument with the absolute path to this repository's `zephyr-mcp-server.js`. In JSON, Windows path separators must be escaped as `\\`. The server loads credentials from the `.env` file beside the script, so they do not need to be added to `mcp.json`. After saving, start the server from the MCP servers view or reload the VS Code window; then select the tools when using GitHub Copilot in Agent mode.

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
node --check zephyr-mcp-server.js
```
