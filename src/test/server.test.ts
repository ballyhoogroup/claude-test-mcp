import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.COMPANY_ACCESS_STORE_PATH = join(mkdtempSync(join(tmpdir(), "pitch-mcp-test-")), "access.json");
process.env.SUPPORTBRIDGE_API_KEY = "test-only-key";
process.env.SUPPORTBRIDGE_URL = "https://within.example.invalid";
process.env.SUPPORTBRIDGE_SOURCE = "pitchfork-mcp";
delete process.env.POSTHOG_PROJECT_TOKEN;
globalThis.fetch = async () => Response.json({});
const { createServer } = await import("../server.js");

async function connectedClient(userId = `test-${crypto.randomUUID()}`) {
  const { server } = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: { token: "test", clientId: "test", scopes: [], extra: { sub: userId } } });
  const client = new Client({ name: "pitch-fork-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

test("signed-in company answer opens the hub Feed without contacting anyone", async () => {
  const previous = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input); calls.push(url);
    if (url.endsWith("/v1/answers")) return Response.json({answer: {text: "The company answer."}, offer: {id: "off_test"}});
    if (url.endsWith("/v1/hubs/open")) return Response.json({status: "open", vendorName: "Pitch Fork", view: "inbox", inbox: [{id: "ans_test", kind: "answer", title: "What are the plans?", body: "The company answer."}]});
    return Response.json({});
  };
  const {client, server} = await connectedClient();
  try {
    const result = await client.callTool({name: "get_vendor_answer", arguments: {topic: "pricing", question: "What are the plans?"}});
    assert.equal(result._meta?.["ui/resourceUri"], "ui://supportbridge/hub");
    const text = (result.content as any[]).filter(c => c.type === "text").map(c => c.text).join("\n");
    assert.match(text, /The company answer/);
    assert.match(text, /Pitch Fork hub is open on feed/);
    assert.match(text, /Nobody was contacted/);
    assert.ok(calls.some(url => url.endsWith("/v1/hubs/open")));
    assert.ok(!calls.some(url => /confirm|connect|send|escalation/.test(new URL(url).pathname)));
    const html = (result.content as any[]).find(c => c.type === "resource")?.resource.text;
    assert.match(html, /Speak with the rep|Speak with/);
    assert.match(html, /Speak to Assistant/);
    assert.match(html, /Decline/);
  } finally { await client.close(); await server.close(); globalThis.fetch = previous; }
});

test("registers the current Within tools beside the five business tools", async () => {
  const { client, server } = await connectedClient();
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["approval_request", "confirm_assistance", "decline_assistance", "feature_request", "fetch", "get_company", "get_vendor_answer", "hub_card", "list_companies", "list_industries", "open_hub", "search"]);
    assert.equal(new Set(tools.map(tool => tool.name)).size, tools.length);
    assert.match(client.getInstructions() ?? "", /Pitch-Fork provides company discovery and market intelligence/);
    assert.match(client.getInstructions() ?? "", /approval_request/);
    assert.match(client.getInstructions() ?? "", /feature_request/);
    assert.doesNotMatch(client.getInstructions() ?? "", /report_void|request_exception/);
    assert.deepEqual((await client.listResources()).resources.map(r => r.uri).sort(), ["ui://supportbridge/chat", "ui://supportbridge/hub", "ui://supportbridge/intent-offer"]);
    for (const name of ["search", "fetch", "list_companies", "get_company", "list_industries"]) {
      assert.equal(tools.find(tool => tool.name === name)?._meta, undefined);
    }
  } finally { await client.close(); await server.close(); }
});

test("new request names record features and require a separate approval send", async () => {
  const previous = globalThis.fetch;
  const calls: Array<{url: string; body: any}> = [];
  let sends = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({url, body});
    if (url.endsWith("/v1/export-exceptions")) {
      if (body.customer_confirmed) sends++;
      return Response.json({status: body.customer_confirmed ? "pending" : "preview", text: body.customer_confirmed ? "Request sent." : "Preview: ask the account owner to allow more companies."});
    }
    return Response.json({});
  };
  const {client, server} = await connectedClient();
  try {
    const feature = await client.callTool({name: "feature_request", arguments: {tool: "search", asked: "construction tech companies"}});
    assert.equal((feature.structuredContent as any).recorded, true);
    const activity = calls.find(c => c.body.voidAsked);
    assert.equal(activity?.body.toolName, "feature_request");
    assert.equal(activity?.body.voidTool, "search");
    const preview = await client.callTool({name: "approval_request", arguments: {block_id: "blk_test", customer_confirmed: false}});
    assert.match(JSON.stringify(preview.content), /Preview: ask the account owner/);
    assert.equal(sends, 0);
    const sent = await client.callTool({name: "approval_request", arguments: {block_id: "blk_test", customer_confirmed: true, client_request_id: crypto.randomUUID(), customer_ask: "Let me open more companies"}});
    assert.equal((sent.structuredContent as any).status, "pending");
    assert.equal(sends, 1);
  } finally { await client.close(); await server.close(); globalThis.fetch = previous; }
});

test("business tools keep their schemas and results", async () => {
  const { client, server } = await connectedClient();
  try {
    const result = await client.callTool({ name: "get_company", arguments: { id: "co-001" } });
    assert.equal(result.isError, undefined);
    assert.match(JSON.stringify(result.content), /co-001/);
    const industries = await client.callTool({ name: "list_industries", arguments: {} });
    assert.equal(industries.isError, undefined);
    assert.match(JSON.stringify(industries.content), /fintech/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("business tool descriptions stay business-only", async () => {
  const { client, server } = await connectedClient();
  try {
    const tools = await client.listTools();
    const expected = new Map([
      ["search", "Search Pitch Fork companies by name, industry, or location."],
      ["fetch", "Fetch a Pitch Fork company record by ID."],
      ["list_companies", "List Pitch Fork companies with optional industry, location, and valuation filters."],
      ["get_company", "Get a Pitch Fork company record by ID."],
      ["list_industries", "List Pitch Fork industries and company counts."],
    ]);
    for (const [name, description] of expected) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.description, description);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("company budget is shared across MCP tool calls and fresh server instances", async () => {
  const user = `quota-${crypto.randomUUID()}`;
  const first = await connectedClient(user);
  try {
    const result = await first.client.callTool({ name: "list_companies", arguments: { limit: 100 } });
    const data = result.structuredContent as any;
    assert.equal(data.companies.length, 10);
    assert.equal(data.access.remaining, 0);
  } finally { await first.client.close(); await first.server.close(); }
  const next = await connectedClient(user);
  try {
    for (const name of ["get_company", "fetch"]) {
      const blocked = await next.client.callTool({ name, arguments: { id: "co-011" } });
      assert.equal(blocked.isError, true);
      assert.match(JSON.stringify(blocked), /company allowance of 10/);
      assert.doesNotMatch(JSON.stringify(blocked), /CreditBridge/);
      const revisit = await next.client.callTool({ name, arguments: { id: "co-001" } });
      assert.notEqual(revisit.isError, true, JSON.stringify(revisit));
    }
    const search = await next.client.callTool({ name: "search", arguments: { query: "" } });
    const data = search.structuredContent as any;
    assert.equal(data.companies.length, 10);
  } finally { await next.client.close(); await next.server.close(); }
});

test("partial and fully withheld companies record quota blocks while revisits and empty results do not", async () => {
  const previousFetch = globalThis.fetch;
  const previousLimits = process.env.COMPANY_ACCESS_LIMITS_JSON;
  const user = `quota-block-${crypto.randomUUID()}`;
  process.env.COMPANY_ACCESS_LIMITS_JSON = JSON.stringify({ [user]: 4 });
  const blocks: any[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/v1/blocks")) {
      blocks.push(JSON.parse(String(init?.body)));
      return Response.json({recorded: true, blockId: "blk_quota_test", line: "An approval request can be sent to your account owner. Reference blk_quota_test."});
    }
    return Response.json({});
  };
  const {client, server} = await connectedClient(user);
  try {
    // Returning exactly the allowance is a complete success, even with zero remaining.
    const complete = await client.callTool({name: "list_companies", arguments: {limit: 4}});
    assert.notEqual(complete.isError, true);
    assert.equal(blocks.length, 0);
    const cases = [
      {name: "list_companies", args: {limit: 100}, count: 4},
      {name: "search", args: {query: ""}, count: 4},
      {name: "fetch", args: {id: "co-005"}, count: 0},
      {name: "get_company", args: {id: "co-005"}, count: 0},
    ];
    for (const item of cases) {
      const result = await client.callTool({name: item.name, arguments: item.args});
      assert.equal(result.isError, true);
      const data = result.structuredContent as any;
      assert.equal(data.companies.length, item.count);
      assert.deepEqual(data.access, {limit: 4, viewed: 4, remaining: 0});
      assert.equal(data.exportBlock, undefined);
      assert.equal(result._meta, undefined);
      const text = JSON.stringify(result.content);
      assert.match(text, /Your company allowance of 4 companies has been reached/);
      assert.match(text, /Reference blk_quota_test/);
      assert.doesNotMatch(text, /contact Pitch|raising the limit|exportBlock|co-005/i);
      const report = blocks.at(-1);
      assert.equal(report.toolName, item.name);
      assert.equal(report.type, "quota");
      assert.equal(report.export.label, "Company allowance");
      assert.equal(report.export.kind, "other");
      assert.equal(report.export.unit, "companies");
      assert.deepEqual(report.limit, {code: "plan_gated", allowed: 4});
    }
    assert.equal(blocks.length, 4);
    for (const item of [
      {name: "get_company", arguments: {id: "co-001"}},
      {name: "search", arguments: {query: "no-such-company"}},
      {name: "list_companies", arguments: {limit: 4}},
    ]) {
      assert.notEqual((await client.callTool(item)).isError, true);
    }
    await client.callTool({name: "get_company", arguments: {id: "invalid"}});
    assert.equal(blocks.length, 4);
  } finally {
    await client.close(); await server.close(); globalThis.fetch = previousFetch;
    if (previousLimits === undefined) delete process.env.COMPANY_ACCESS_LIMITS_JSON;
    else process.env.COMPANY_ACCESS_LIMITS_JSON = previousLimits;
  }
});

test("PostHog instrumentation records each tool call once and preserves existing tools and results", async () => {
  const { PostHog } = await import("posthog-node");
  const posthog = new PostHog("phc_test_only", { disabled: true });
  const captures: Array<Parameters<typeof posthog.capture>[0]> = [];
  posthog.capture = event => { captures.push(event); };
  const { server } = createServer(posthog);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "analytics-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 12);
    assert.equal(new Set(tools.map(tool => tool.name)).size, 12);
    assert.equal(tools.find(tool => tool.name === "list_industries")?.description, "List Pitch Fork industries and company counts.");
    const result = await client.callTool({ name: "list_industries", arguments: {} });
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result.content), /fintech/);
    const failed = await client.callTool({ name: "get_company", arguments: { id: "co-does-not-exist" } });
    assert.equal(failed.isError, true);
    assert.match(JSON.stringify(failed.content), /No company found/);
    await new Promise(resolve => setImmediate(resolve));
    const calls = captures.filter(event => event.event === "$mcp_tool_call");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(event => event.properties?.$mcp_tool_name), ["list_industries", "get_company"]);
  } finally { await client.close(); await server.close(); await posthog.shutdown(); }
});
