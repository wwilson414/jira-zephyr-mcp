const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const jwt = require('atlassian-jwt');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const JIRA_HOST = 'cloud-cs.atlassian.net';
const ZEPHYR_HOST = 'prod-api.zephyr4jiracloud.com';
const ZEPHYR_BASE_PATH = '/connect/public/rest/api/1.0';

const ENV_FILE_PATH = path.join(__dirname, '.env');

const STATUS_MAP = {
  pass: 1,
  fail: 2,
  wip: 3,
  blocked: 4,
  unexecuted: -1,
};

function getEnv() {
  const env = { ...process.env };
  if (fs.existsSync(ENV_FILE_PATH)) {
    const lines = fs.readFileSync(ENV_FILE_PATH, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m && !env[m[1]]) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

function httpsRequest(host, pathStr, method = 'GET', headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        host,
        port: 443,
        path: pathStr,
        method,
        headers: {
          Accept: 'application/json',
          ...headers,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: 25000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to ${host}${pathStr} timed out`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function assertSuccessfulResponse(response, service, pathStr) {
  if (response.status >= 200 && response.status < 300) return response;
  const details =
    typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
  throw new Error(
    `${service} request ${pathStr} failed with HTTP ${response.status}: ${details.slice(0, 500)}`
  );
}

async function jiraRequest(env, pathStr, method = 'GET', body = null) {
  if (!env.JIRA_EMAIL || !env.JIRA_API_TOKEN) {
    throw new Error('Missing JIRA_EMAIL or JIRA_API_TOKEN configuration');
  }
  const auth = 'Basic ' + Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64');
  const response = await httpsRequest(JIRA_HOST, pathStr, method, { Authorization: auth }, body);
  return assertSuccessfulResponse(response, 'Jira', pathStr);
}

async function zephyrRequest(env, subPath, method = 'GET', body = null) {
  if (!env.USER_ACCOUNT_ID || !env.ZEPHYR_ACCESS_KEY || !env.ZEPHYR_SECRET_KEY) {
    throw new Error('Missing USER_ACCOUNT_ID, ZEPHYR_ACCESS_KEY, or ZEPHYR_SECRET_KEY configuration');
  }
  const fullPath = `${ZEPHYR_BASE_PATH}${subPath}`;
  const qshPath = fullPath.startsWith('/connect/')
    ? fullPath.slice('/connect'.length)
    : fullPath;
  const reqObj = jwt.fromMethodAndUrl(method, qshPath);
  const now = Math.floor(Date.now() / 1000);
  const token = jwt.encodeSymmetric(
    {
      sub: env.USER_ACCOUNT_ID,
      qsh: jwt.createQueryStringHash(reqObj),
      iss: env.ZEPHYR_ACCESS_KEY,
      iat: now,
      exp: now + 360,
    },
    env.ZEPHYR_SECRET_KEY
  );

  const response = await httpsRequest(
    ZEPHYR_HOST,
    fullPath,
    method,
    {
      Authorization: `JWT ${token}`,
      zapiAccessKey: env.ZEPHYR_ACCESS_KEY,
    },
    body
  );
  return assertSuccessfulResponse(response, 'Zephyr', fullPath);
}

function buildQuery(params) {
  return new URLSearchParams(
    Object.entries(params)
      .filter(([, value]) => value !== undefined && value !== null)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, String(value)])
  ).toString();
}

// ── 纯按 Cycle Name 遍历项目下的所有版本解析真实 Cycle ID ──────────────────────
async function resolveCycleByName(env, projectKey, cycleName, requestedVersionId) {
  if (typeof cycleName !== 'string' || !cycleName.trim()) {
    throw new Error('cycleName must be a non-empty string');
  }
  if (
    requestedVersionId !== undefined &&
    !/^(?:-1|\d+)$/.test(String(requestedVersionId))
  ) {
    throw new Error(`Invalid versionId: ${requestedVersionId}`);
  }
  // 1. 获取 Project ID
  const proj = await jiraRequest(env, `/rest/api/2/project/${encodeURIComponent(projectKey)}`);
  if (!proj.body?.id) throw new Error(`Project "${projectKey}" not found`);
  const projectId = proj.body.id;

  // 2. Use the requested version, or search every version including Unscheduled.
  let versionIds;
  if (requestedVersionId !== undefined) {
    versionIds = [String(requestedVersionId)];
  } else {
    const versionsRes = await jiraRequest(
      env,
      `/rest/api/2/project/${encodeURIComponent(projectKey)}/versions`
    );
    const versionList = Array.isArray(versionsRes.body) ? versionsRes.body : [];
    versionIds = [...new Set(['-1', ...versionList.map((v) => String(v.id))])];
  }

  const target = cycleName.trim().toLowerCase();
  const allFoundNames = [];
  const versionErrors = [];

  // 3. 遍历各版本查找周期（注意查询参数必须按字母升序排序：projectId 在前，versionId 在后）
  for (const vId of versionIds) {
    const query = buildQuery({ projectId, versionId: vId });
    let res;
    try {
      res = await zephyrRequest(env, `/cycles/search?${query}`);
    } catch (error) {
      if (vId !== '-1' || !error.message.includes('HTTP 400')) throw error;
      versionErrors.push(`${vId}: ${error.message}`);
      continue;
    }
    if (!res.body || typeof res.body !== 'object') continue;

    for (const [id, cycleObj] of Object.entries(res.body)) {
      if (id === 'recordsCount' || !cycleObj || typeof cycleObj !== 'object') continue;
      const cName = String(cycleObj.name || '').trim();
      if (!cName) continue;
      allFoundNames.push(cName);

      // 按名称匹配（不区分大小写）
      if (cName.toLowerCase() === target) {
        return {
          projectId,
          versionId: vId,
          cycleId: cycleObj.id || id,
          cycleName: cName,
        };
      }
    }
  }

  const sample = allFoundNames.slice(0, 10).join(', ');
  throw new Error(
    `未在项目 "${projectKey}" 中找到名称为 "${cycleName}" 的测试周期。\n` +
    `检测到的部分现有周期名称: [${sample || '无'}]` +
    (versionErrors.length ? `\n版本查询错误: ${versionErrors.join('; ')}` : '')
  );
}

// ── 查询 Jira 项目中的 Test 类型记录 ─────────────────────────────────────────
async function searchJiraTestIssues(jql) {
  const env = getEnv();
  const issues = [];
  let nextPageToken;
  const pageSize = 100;

  while (true) {
    const params = {
      jql,
      fields: 'summary,issuetype,status',
      maxResults: String(pageSize),
    };
    if (nextPageToken) params.nextPageToken = nextPageToken;
    const query = new URLSearchParams(params);
    const res = await jiraRequest(env, `/rest/api/3/search/jql?${query}`);
    const page = res.body?.issues;
    if (!Array.isArray(page)) {
      throw new Error('Jira search response did not contain an issues array');
    }

    issues.push(
      ...page.map((issue) => ({
        issueKey: issue.key,
        issueId: issue.id,
        issueType: issue.fields?.issuetype?.name,
        summary: issue.fields?.summary,
        status: issue.fields?.status?.name,
      }))
    );

    const nextToken = res.body.nextPageToken;
    if (!nextToken) break;
    if (nextToken === nextPageToken) {
      throw new Error('Jira search returned a repeated nextPageToken');
    }
    if (issues.length >= 10000) {
      throw new Error('Jira Test search exceeded the 10000 issue safety limit');
    }
    nextPageToken = nextToken;
  }

  return issues;
}

async function queryJiraTestIssues(projectKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }
  return searchJiraTestIssues(
    `project = "${projectKey}" AND issuetype = Test ORDER BY key ASC`
  );
}

async function queryJiraActiveSprintTests(sprintName, projectKey) {
  if (typeof sprintName !== 'string' || !sprintName.trim()) {
    throw new Error('sprintName must be a non-empty string');
  }
  if (projectKey !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }

  const escapedSprintName = sprintName.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const projectClause = projectKey ? `project = "${projectKey}" AND ` : '';
  const jql =
    `${projectClause}sprint = "${escapedSprintName}" AND ` +
    'sprint in openSprints() AND issuetype = Test ORDER BY key ASC';
  return searchJiraTestIssues(jql);
}

async function queryJiraStoryTestCases(storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey)) {
    throw new Error(`Invalid Jira issue key: ${storyKey}`);
  }
  return searchJiraTestIssues(
    `issue in linkedIssues("${storyKey}") AND issuetype = Test ORDER BY key ASC`
  );
}

function jiraAdfToText(node) {
  if (Array.isArray(node)) return node.map(jiraAdfToText).join('');
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';

  const content = (node.content || []).map(jiraAdfToText).join('');
  if (node.type === 'listItem') return `- ${content.trim()}\n`;
  if (node.type === 'paragraph' || node.type === 'heading') return `${content}\n`;
  if (node.type === 'tableCell' || node.type === 'tableHeader') return `${content} | `;
  if (node.type === 'tableRow') return `${content.trim()}\n`;
  return content;
}

async function queryJiraStory(storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey)) {
    throw new Error(`Invalid Jira issue key: ${storyKey}`);
  }

  const env = getEnv();
  const issueRes = await jiraRequest(
    env,
    `/rest/api/3/issue/${encodeURIComponent(storyKey)}?fields=summary,description,issuetype,status,priority,assignee,created,updated,issuelinks`
  );
  const issue = issueRes.body;
  const fields = issue?.fields;
  if (fields?.issuetype?.name?.trim().toLowerCase() !== 'story') {
    throw new Error(`Jira issue "${storyKey}" is not a Story`);
  }

  const linkedIssues = (fields.issuelinks || []).flatMap((link) => {
    const links = [];
    for (const [direction, linkedIssue] of [
      ['outward', link.outwardIssue],
      ['inward', link.inwardIssue],
    ]) {
      if (!linkedIssue) continue;
      links.push({
        issueKey: linkedIssue.key,
        issueType: linkedIssue.fields?.issuetype?.name,
        summary: linkedIssue.fields?.summary,
        status: linkedIssue.fields?.status?.name,
        linkType: link.type?.name,
        direction,
      });
    }
    return links;
  });

  return {
    storyKey: issue.key,
    storyId: issue.id,
    summary: fields.summary,
    description: jiraAdfToText(fields.description).trim(),
    status: fields.status?.name,
    priority: fields.priority?.name,
    assignee: fields.assignee?.displayName,
    created: fields.created,
    updated: fields.updated,
    linkedIssues,
  };
}

function toJiraDescriptionDocument(description) {
  return {
    type: 'doc',
    version: 1,
    content: description.split(/\r\n?|\n/).map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  };
}

async function createJiraZephyrTestCase(storyKey, summary, description, testSteps) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(storyKey)) {
    throw new Error(`Invalid Jira story key: ${storyKey}`);
  }
  if (typeof summary !== 'string' || !summary.trim()) {
    throw new Error('summary must be a non-empty string');
  }
  if (typeof description !== 'string' || !description.trim()) {
    throw new Error('description must be a non-empty string');
  }
  if (!Array.isArray(testSteps) || testSteps.length === 0) {
    throw new Error('testSteps must contain at least one test step');
  }
  for (const [index, testStep] of testSteps.entries()) {
    if (typeof testStep.step !== 'string' || !testStep.step.trim()) {
      throw new Error(`testSteps[${index}].step must be a non-empty string`);
    }
    if (
      typeof testStep.expectedResult !== 'string' ||
      !testStep.expectedResult.trim()
    ) {
      throw new Error(`testSteps[${index}].expectedResult must be a non-empty string`);
    }
    if (testStep.data !== undefined && typeof testStep.data !== 'string') {
      throw new Error(`testSteps[${index}].data must be a string`);
    }
  }

  const env = getEnv();
  const storyRes = await jiraRequest(
    env,
    `/rest/api/3/issue/${encodeURIComponent(storyKey)}?fields=issuetype,project`
  );
  const storyFields = storyRes.body?.fields;
  if (storyFields?.issuetype?.name?.trim().toLowerCase() !== 'story') {
    throw new Error(`Jira issue "${storyKey}" is not a Story`);
  }
  const projectKey = storyFields.project?.key;
  if (!projectKey) {
    throw new Error(`Jira Story "${storyKey}" response is missing its project key`);
  }

  const projectRes = await jiraRequest(
    env,
    `/rest/api/2/project/${encodeURIComponent(projectKey)}`
  );
  const projectId = projectRes.body?.id;
  if (!projectId) throw new Error(`Project "${projectKey}" not found`);

  const createRes = await jiraRequest(env, '/rest/api/3/issue', 'POST', {
    fields: {
      project: { key: projectKey },
      issuetype: { name: 'Test' },
      summary: summary.trim(),
      description: toJiraDescriptionDocument(description.trim()),
    },
  });
  const issueKey = createRes.body?.key;
  const issueId = createRes.body?.id;
  if (!issueKey || !issueId) {
    throw new Error('Jira created the Test issue without returning its key and ID');
  }

  let storyLink;
  try {
    await jiraRequest(env, '/rest/api/3/issueLink', 'POST', {
      type: { name: 'Test Case' },
      inwardIssue: { key: issueKey },
      outwardIssue: { key: storyKey },
    });
    storyLink = { success: true };
  } catch (error) {
    storyLink = { success: false, error: error.message };
  }

  const steps = [];
  const query = buildQuery({ projectId });
  for (const [index, testStep] of testSteps.entries()) {
    try {
      const stepRes = await zephyrRequest(
        env,
        `/teststep/${encodeURIComponent(issueId)}?${query}`,
        'POST',
        {
          step: testStep.step.trim(),
          data: testStep.data || '',
          result: testStep.expectedResult.trim(),
        }
      );
      steps.push({
        index: index + 1,
        id: stepRes.body?.id,
        success: true,
      });
    } catch (error) {
      steps.push({ index: index + 1, success: false, error: error.message });
    }
  }

  return {
    issueKey,
    issueId,
    projectKey,
    summary: summary.trim(),
    storyKey,
    storyLink,
    zephyrTestDetails: {
      stepCount: testSteps.length,
      steps,
    },
    success: storyLink.success && steps.every((step) => step.success),
  };
}

async function getZephyrTestIssueDetails(issueKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
    throw new Error(`Invalid Jira issue key: ${issueKey}`);
  }
  const env = getEnv();
  const issueRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=issuetype,project`
  );
  const fields = issueRes.body?.fields;
  if (fields?.issuetype?.name?.trim().toLowerCase() !== 'test') {
    throw new Error(`Jira issue "${issueKey}" is not a Test`);
  }
  const projectId = fields.project?.id;
  if (!projectId) {
    throw new Error(`Jira Test "${issueKey}" response is missing its project ID`);
  }
  if (!issueRes.body?.id) {
    throw new Error(`Jira Test "${issueKey}" response is missing its issue ID`);
  }
  return { env, issueId: issueRes.body.id, projectId };
}

async function queryZephyrTestSteps(issueKey) {
  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);
  const response = await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}?${buildQuery({ projectId })}`
  );
  return { issueKey, testSteps: response.body };
}

async function updateZephyrTestStep(issueKey, stepId, step, data, expectedResult) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(stepId))) {
    throw new Error(`Invalid Zephyr test step ID: ${stepId}`);
  }
  if (typeof step !== 'string' || !step.trim()) {
    throw new Error('step must be a non-empty string');
  }
  if (typeof data !== 'string') {
    throw new Error('data must be a string');
  }
  if (typeof expectedResult !== 'string' || !expectedResult.trim()) {
    throw new Error('expectedResult must be a non-empty string');
  }

  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);

  await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}/${encodeURIComponent(stepId)}?${buildQuery({ projectId })}`,
    'PUT',
    {
      id: String(stepId),
      step: step.trim(),
      data,
      result: expectedResult.trim(),
    }
  );

  return { issueKey, stepId: String(stepId), success: true };
}

async function deleteZephyrTestStep(issueKey, stepId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(stepId))) {
    throw new Error(`Invalid Zephyr test step ID: ${stepId}`);
  }

  const { env, issueId, projectId } = await getZephyrTestIssueDetails(issueKey);
  await zephyrRequest(
    env,
    `/teststep/${encodeURIComponent(issueId)}/${encodeURIComponent(stepId)}?${buildQuery({ projectId })}`,
    'DELETE'
  );

  return { issueKey, stepId: String(stepId), success: true };
}

async function createZephyrCycleWithStoryTests(projectKey, versionId, cycleName, storyKey) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(projectKey)) {
    throw new Error(`Invalid Jira project key: ${projectKey}`);
  }
  if (!/^(?:-1|\d+)$/.test(String(versionId))) {
    throw new Error(`Invalid versionId: ${versionId}`);
  }
  if (typeof cycleName !== 'string' || !cycleName.trim()) {
    throw new Error('cycleName must be a non-empty string');
  }

  const env = getEnv();
  const projectRes = await jiraRequest(
    env,
    `/rest/api/2/project/${encodeURIComponent(projectKey)}`
  );
  const projectId = projectRes.body?.id;
  if (!projectId) throw new Error(`Project "${projectKey}" not found`);

  const versionString = String(versionId);
  const listCycles = async () => {
    const query = buildQuery({ projectId, versionId: versionString });
    const response = await zephyrRequest(env, `/cycles/search?${query}`);
    const body = response.body;
    if (Array.isArray(body)) return body;
    if (!body || typeof body !== 'object') {
      throw new Error('Zephyr cycles response is invalid');
    }
    return Object.entries(body)
      .filter(([key, value]) => key !== 'recordsCount' && value && typeof value === 'object')
      .map(([id, value]) => ({ ...value, id: value.id || id }));
  };

  const normalizedCycleName = cycleName.trim().toLowerCase();
  const existingCycles = await listCycles();
  const existingCycle = existingCycles.find(
    (cycle) => String(cycle.name || '').trim().toLowerCase() === normalizedCycleName
  );
  if (existingCycle) {
    throw new Error(
      `Cycle "${cycleName}" already exists in version "${versionString}" ` +
      `(cycleId: ${existingCycle.id})`
    );
  }

  const testCases = await queryJiraStoryTestCases(storyKey);
  if (!testCases.length) {
    throw new Error(`No linked Jira Test cases found for story "${storyKey}"`);
  }

  const cycleRes = await zephyrRequest(env, '/cycle', 'POST', {
    name: cycleName.trim(),
    projectId: Number(projectId),
    versionId: Number(versionString),
  });
  let cycleId = cycleRes.body?.id || cycleRes.body?.cycleId;
  if (!cycleId) {
    const createdCycles = await listCycles();
    cycleId = createdCycles.find(
      (cycle) => String(cycle.name || '').trim().toLowerCase() === normalizedCycleName
    )?.id;
  }
  if (!cycleId) {
    throw new Error(
      `Cycle "${cycleName}" may have been created, but Zephyr did not return its cycle ID`
    );
  }

  const results = [];
  for (const testCase of testCases) {
    try {
      const executionRes = await zephyrRequest(env, '/execution', 'POST', {
        issueId: Number(testCase.issueId),
        projectId: Number(projectId),
        versionId: Number(versionString),
        cycleId,
        status: { id: STATUS_MAP.unexecuted },
      });
      results.push({
        issueKey: testCase.issueKey,
        executionId: executionRes.body?.id || executionRes.body?.execution?.id,
        status: 'UNEXECUTED',
        success: true,
      });
    } catch (error) {
      results.push({ issueKey: testCase.issueKey, success: false, error: error.message });
    }
  }

  return {
    cycleName: cycleName.trim(),
    cycleId,
    projectKey,
    versionId: versionString,
    testCaseCount: testCases.length,
    executions: results,
  };
}

async function updateJiraTestIssueStatus(issueKey, targetStatus) {
  const env = getEnv();
  const encodedIssueKey = encodeURIComponent(issueKey);
  const issueRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodedIssueKey}?fields=issuetype,status`
  );
  const fields = issueRes.body?.fields;
  if (!fields?.issuetype?.name) {
    throw new Error(`Jira issue "${issueKey}" response is missing its issue type`);
  }
  if (fields.issuetype.name.trim().toLowerCase() !== 'test') {
    throw new Error(`Jira issue "${issueKey}" is type "${fields.issuetype.name}", not "Test"`);
  }
  if (fields.status?.name?.trim().toLowerCase() === targetStatus.trim().toLowerCase()) {
    return {
      issueKey,
      fromStatus: fields.status.name,
      status: fields.status.name,
      success: true,
      unchanged: true,
    };
  }

  const transitionsRes = await jiraRequest(
    env,
    `/rest/api/2/issue/${encodedIssueKey}/transitions?expand=transitions.fields`
  );
  const transitions = transitionsRes.body?.transitions;
  if (!Array.isArray(transitions)) {
    throw new Error(`Jira transitions response for "${issueKey}" is invalid`);
  }

  const transition = transitions.find(
    (item) => item.to?.name?.trim().toLowerCase() === targetStatus.trim().toLowerCase()
  );
  if (!transition) {
    const availableStatuses = transitions.map((item) => item.to?.name).filter(Boolean);
    throw new Error(
      `No available Jira transition to "${targetStatus}" for "${issueKey}". ` +
      `Available statuses: ${availableStatuses.join(', ') || 'none'}`
    );
  }

  await jiraRequest(env, `/rest/api/2/issue/${encodedIssueKey}/transitions`, 'POST', {
    transition: { id: String(transition.id) },
  });

  return {
    issueKey,
    fromStatus: fields.status?.name,
    status: transition.to.name,
    success: true,
  };
}

async function updateJiraTestStatuses(issueKeys, targetStatus) {
  if (!Array.isArray(issueKeys) || issueKeys.length === 0) {
    throw new Error('issueKeys must contain at least one Jira issue key');
  }
  if (typeof targetStatus !== 'string' || !targetStatus.trim()) {
    throw new Error('targetStatus must be a non-empty string');
  }

  const results = [];
  for (const issueKey of issueKeys) {
    try {
      results.push(await updateJiraTestIssueStatus(issueKey, targetStatus));
    } catch (error) {
      results.push({ issueKey, success: false, error: error.message });
    }
  }
  return results;
}

async function searchCycleExecutions(env, projectId, versionId, cycleId, issueId) {
  const executions = [];
  let offset = 0;
  const pageSize = 50;

  while (true) {
    const query = buildQuery({
      issueId,
      offset,
      projectId,
      size: pageSize,
      versionId,
    });
    const res = await zephyrRequest(
      env,
      `/executions/search/cycle/${encodeURIComponent(cycleId)}?${query}`
    );
    const page = res.body?.searchObjectList;
    if (!Array.isArray(page)) {
      throw new Error(`Zephyr executions response for cycle "${cycleId}" is invalid`);
    }

    executions.push(...page);
    offset += page.length;
    const totalCount = Number(res.body.totalCount);
    if (page.length === 0 || page.length < pageSize ||
        (Number.isFinite(totalCount) && executions.length >= totalCount)) {
      break;
    }
  }

  return executions;
}

// ── 查询指定 Cycle Name 下的所有测试执行状态 ─────────────────────────────────
async function queryExecutions(projectKey, cycleName, versionId) {
  const env = getEnv();
  const resolved = await resolveCycleByName(env, projectKey, cycleName, versionId);
  const items = await searchCycleExecutions(
    env,
    resolved.projectId,
    resolved.versionId,
    resolved.cycleId
  );
  const STATUS_NAME_MAP = { '-1': 'UNEXECUTED', '1': 'PASS', '2': 'FAIL', '3': 'WIP', '4': 'BLOCKED' };

  return items.map((e) => {
    const exec = e.execution || e;
    const rawStatus = exec.status;
    const statusId =
      rawStatus && typeof rawStatus === 'object' ? rawStatus.id : rawStatus;
    const status =
      rawStatus && typeof rawStatus === 'object'
        ? rawStatus.name || STATUS_NAME_MAP[String(statusId)] || JSON.stringify(rawStatus)
        : STATUS_NAME_MAP[String(statusId)] || String(statusId);
    return {
      issueKey: e.issueKey,
      executionId: exec.id,
      status,
    };
  });
}

// ── 批量更新指定 Cycle Name 下特定 Issue 的状态 ──────────────────────────────
async function updateExecutions(projectKey, cycleName, issueKeys, statusLabel) {
  const env = getEnv();
  const statusCode = STATUS_MAP[statusLabel.toLowerCase()];
  if (statusCode === undefined) throw new Error(`Invalid status: ${statusLabel}`);

  const { projectId, versionId, cycleId } = await resolveCycleByName(env, projectKey, cycleName);
  const today = new Date().toISOString().slice(0, 10);
  const comment = `Status set to ${statusLabel.toUpperCase()} by Copilot Agent - ${today}`;

  const results = [];
  for (const key of issueKeys) {
    const issueRes = await jiraRequest(
      env,
      `/rest/api/2/issue/${encodeURIComponent(key)}?fields=id`
    );
    const issueId = issueRes.body?.id;
    if (!issueId) {
      results.push({ issueKey: key, success: false, error: 'Issue not found in Jira' });
      continue;
    }

    const executions = await searchCycleExecutions(env, projectId, versionId, cycleId, issueId);
    if (!executions.length) {
      results.push({ issueKey: key, success: false, error: 'No execution record found in this cycle' });
      continue;
    }

    for (const item of executions) {
      const exec = item.execution || item;
      const updateRes = await zephyrRequest(env, `/execution/${exec.id}`, 'PUT', {
        id: exec.id,
        issueId: Number(issueId),
        projectId: Number(projectId),
        versionId: Number(versionId),
        cycleId,
        status: { id: statusCode },
        comment,
      });

      results.push({
        issueKey: key,
        executionId: exec.id,
        success: true,
        status: statusLabel.toUpperCase(),
      });
    }
  }
  return results;
}

// ── MCP Server 注册 ──────────────────────────────────────────────────────────
function createMcpServer() {
const server = new Server(
  { name: 'jira-zephyr-mcp-server', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'query_jira_test_issues',
        description: 'Query Jira issues of type Test in a project, including each issue status.',
        inputSchema: {
          type: 'object',
          properties: {
            projectKey: { type: 'string', description: 'Jira Project Key, e.g. "CTV"' },
          },
          required: ['projectKey'],
        },
      },
      {
        name: 'query_jira_active_sprint_tests',
        description: 'Query Test issues in a named active Jira sprint and return their Jira statuses.',
        inputSchema: {
          type: 'object',
          properties: {
            sprintName: { type: 'string', description: 'Active Jira sprint name, e.g. "SHZ_VSE-2621"' },
            projectKey: { type: 'string', description: 'Optional Jira Project Key, e.g. "CTV"' },
          },
          required: ['sprintName'],
        },
      },
      {
        name: 'query_jira_story_test_cases',
        description: 'Query Jira Test issues linked to a story and return their Jira statuses.',
        inputSchema: {
          type: 'object',
          properties: {
            storyKey: { type: 'string', description: 'Jira story key, e.g. "CTV-41940"' },
          },
          required: ['storyKey'],
        },
      },
      {
        name: 'query_jira_story',
        description: 'Query a Jira Story and its linked issues.',
        inputSchema: {
          type: 'object',
          properties: {
            storyKey: { type: 'string', description: 'Jira story key, e.g. "CTV-41940"' },
          },
          required: ['storyKey'],
        },
      },
      {
        name: 'create_jira_zephyr_test_case',
        description: 'Create a Jira Test for a Story, link it to the Story, and add ordered Zephyr Squad steps. Write all Jira content in English. Use summary "[<feature/area>] <behavior being verified>"; use relevant sections such as Objective, Preconditions, or Notes in the plain-text description as needed; make each step one action with input values in data and an observable expectedResult.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            storyKey: {
              type: 'string',
              minLength: 1,
              pattern: '^[A-Za-z][A-Za-z0-9_]*-\\d+$',
              description: 'Existing Jira Story key, e.g. "CTV-41940"',
            },
            summary: {
              type: 'string',
              minLength: 1,
              description: 'Use the format "[<feature/area>] <behavior being verified>", e.g. "[Search] Verify filtering by keyword"',
            },
            description: {
              type: 'string',
              minLength: 1,
              description: 'Plain-text description; optionally use relevant labeled sections such as Objective, Preconditions, and Notes. Omit sections that do not apply. Separate lines become Jira paragraphs.',
            },
            testSteps: {
              type: 'array',
              minItems: 1,
              description: 'Zephyr Squad steps in execution order; provide at least one step.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  step: {
                    type: 'string',
                    minLength: 1,
                    description: 'One concrete action to perform at this point in the test',
                  },
                  data: {
                    type: 'string',
                    description: 'Input data for this action; omit or use an empty string when not needed',
                  },
                  expectedResult: {
                    type: 'string',
                    minLength: 1,
                    description: 'Observable result expected after performing the action',
                  },
                },
                required: ['step', 'expectedResult'],
              },
            },
          },
          required: ['storyKey', 'summary', 'description', 'testSteps'],
        },
      },
      {
        name: 'query_zephyr_test_steps',
        description: 'Query Zephyr Squad test steps for a Jira Test issue, including their step IDs.',
        inputSchema: {
          type: 'object',
          properties: {
            issueKey: { type: 'string', description: 'Jira Test issue key, e.g. "CTV-41940"' },
          },
          required: ['issueKey'],
        },
      },
      {
        name: 'update_zephyr_test_step',
        description: 'Replace an existing Zephyr Squad test step. Supply all fields because the update replaces the step content.',
        inputSchema: {
          type: 'object',
          properties: {
            issueKey: { type: 'string', description: 'Jira Test issue key, e.g. "CTV-41940"' },
            stepId: { type: 'string', description: 'Zephyr test step ID returned by query_zephyr_test_steps' },
            step: { type: 'string', description: 'Updated action to perform' },
            data: { type: 'string', description: 'Updated input data; use an empty string when there is no data' },
            expectedResult: { type: 'string', description: 'Updated expected result' },
          },
          required: ['issueKey', 'stepId', 'step', 'data', 'expectedResult'],
        },
      },
      {
        name: 'delete_zephyr_test_step',
        description: 'Delete an existing Zephyr Squad test step from a Jira Test issue.',
        inputSchema: {
          type: 'object',
          properties: {
            issueKey: { type: 'string', description: 'Jira Test issue key, e.g. "CTV-41940"' },
            stepId: { type: 'string', description: 'Zephyr test step ID returned by query_zephyr_test_steps' },
          },
          required: ['issueKey', 'stepId'],
        },
      },
      {
        name: 'create_zephyr_cycle_with_story_tests',
        description: 'Create a Zephyr Squad cycle in a version and add all Test cases linked to a Jira story as unexecuted executions.',
        inputSchema: {
          type: 'object',
          properties: {
            projectKey: { type: 'string', description: 'Jira Project Key, e.g. "CTV"' },
            versionId: { type: 'string', description: 'Jira version ID for the new cycle, e.g. "30087"' },
            cycleName: { type: 'string', description: 'Name for the new Zephyr cycle' },
            storyKey: { type: 'string', description: 'Story key whose linked Test cases should be added' },
          },
          required: ['projectKey', 'versionId', 'cycleName', 'storyKey'],
        },
      },
      {
        name: 'update_jira_test_status',
        description: 'Transition Jira issues of type Test to a target status available in their workflow.',
        inputSchema: {
          type: 'object',
          properties: {
            issueKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'Jira Test issue keys, e.g. ["CTV-41328"]',
            },
            targetStatus: {
              type: 'string',
              description: 'Destination Jira workflow status, e.g. "In Progress"',
            },
          },
          required: ['issueKeys', 'targetStatus'],
        },
      },
      {
        name: 'query_zephyr_executions',
        description: 'Query test case execution statuses under a Zephyr Squad cycle name, optionally restricted to a Jira version ID.',
        inputSchema: {
          type: 'object',
          properties: {
            projectKey: { type: 'string', description: 'Jira Project Key, e.g. "CTV"' },
            cycleName: { type: 'string', description: 'Test Cycle name displayed on UI, e.g. "CTV-41311"' },
            versionId: { type: 'string', description: 'Optional Jira version ID, e.g. "30087"' },
          },
          required: ['projectKey', 'cycleName'],
        },
      },
      {
        name: 'update_zephyr_executions',
        description: 'Batch update test case execution status (pass, fail, wip, blocked, unexecuted) in a test cycle by cycle name.',
        inputSchema: {
          type: 'object',
          properties: {
            projectKey: { type: 'string', description: 'Jira Project Key, e.g. "CTV"' },
            cycleName: { type: 'string', description: 'Test Cycle name displayed on UI, e.g. "CTV-41311"' },
            issueKeys: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of Jira issue keys, e.g. ["CTV-41328", "CTV-41330"]',
            },
            status: {
              type: 'string',
              enum: ['pass', 'fail', 'wip', 'blocked', 'unexecuted'],
              description: 'Target execution status',
            },
          },
          required: ['projectKey', 'cycleName', 'issueKeys', 'status'],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    if (name === 'query_jira_test_issues') {
      const data = await queryJiraTestIssues(args.projectKey);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'query_jira_active_sprint_tests') {
      const data = await queryJiraActiveSprintTests(args.sprintName, args.projectKey);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'query_jira_story_test_cases') {
      const data = await queryJiraStoryTestCases(args.storyKey);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'query_jira_story') {
      const data = await queryJiraStory(args.storyKey);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'create_jira_zephyr_test_case') {
      const data = await createJiraZephyrTestCase(
        args.storyKey,
        args.summary,
        args.description,
        args.testSteps
      );
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'query_zephyr_test_steps') {
      const data = await queryZephyrTestSteps(args.issueKey);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'update_zephyr_test_step') {
      const data = await updateZephyrTestStep(
        args.issueKey,
        args.stepId,
        args.step,
        args.data,
        args.expectedResult
      );
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'delete_zephyr_test_step') {
      const data = await deleteZephyrTestStep(args.issueKey, args.stepId);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'create_zephyr_cycle_with_story_tests') {
      const data = await createZephyrCycleWithStoryTests(
        args.projectKey,
        args.versionId,
        args.cycleName,
        args.storyKey
      );
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'update_jira_test_status') {
      const data = await updateJiraTestStatuses(args.issueKeys, args.targetStatus);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'query_zephyr_executions') {
      const data = await queryExecutions(args.projectKey, args.cycleName, args.versionId);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    if (name === 'update_zephyr_executions') {
      const data = await updateExecutions(
        args.projectKey,
        args.cycleName,
        args.issueKeys,
        args.status
      );
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${err.message}` }],
    };
  }
});

  return server;
}

function isValidBearerToken(header, expectedToken) {
  const match = typeof header === 'string' ? header.match(/^Bearer\s+(.+)$/i) : null;
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function runHttpServer(env) {
  const token = env.MCP_HTTP_TOKEN;
  if (!token || Buffer.byteLength(token) < 32) {
    throw new Error('MCP_HTTP_TOKEN must be configured with at least 32 bytes for HTTP mode');
  }

  const port = Number(env.MCP_HTTP_PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid MCP_HTTP_PORT: ${env.MCP_HTTP_PORT}`);
  }

  const httpServer = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (requestUrl.pathname !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }
    if (!isValidBearerToken(req.headers.authorization, token)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
      res.end();
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
      res.once('close', () => {
        transport.close().catch((error) => console.error('MCP transport close failed:', error));
        server.close().catch((error) => console.error('MCP server close failed:', error));
      });
    } catch (error) {
      console.error('HTTP MCP request failed:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal MCP server error' }));
      }
      transport.close().catch((closeError) => console.error('MCP transport close failed:', closeError));
      server.close().catch((closeError) => console.error('MCP server close failed:', closeError));
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', resolve);
  });
  console.error(`HTTP MCP server listening on http://127.0.0.1:${port}/mcp`);

  const shutdown = () => {
    httpServer.close((error) => {
      if (error) {
        console.error('HTTP MCP server shutdown failed:', error);
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function run() {
  const env = getEnv();
  const mode = env.MCP_TRANSPORT || 'stdio';
  if (mode === 'http') {
    await runHttpServer(env);
    return;
  }
  if (mode !== 'stdio') {
    throw new Error(`Unsupported MCP_TRANSPORT: ${mode}`);
  }
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((e) => {
  console.error('Fatal MCP Server error:', e);
  process.exit(1);
});