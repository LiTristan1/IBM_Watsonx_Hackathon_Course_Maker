#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
// ---------------------------------------------------------------------------
// Credentials — injected via env vars in mcp.json, never hardcoded
// ---------------------------------------------------------------------------
const API_KEY = process.env.WATSONX_API_KEY;
const INSTANCE_URL = process.env.WATSONX_ORCHESTRATE_URL;
if (!API_KEY) {
    console.error("Error: WATSONX_API_KEY environment variable is not set.");
    process.exit(1);
}
if (!INSTANCE_URL) {
    console.error("Error: WATSONX_ORCHESTRATE_URL environment variable is not set.");
    process.exit(1);
}
// ---------------------------------------------------------------------------
// IAM token helper — exchanges IBM Cloud API key for a bearer token
// ---------------------------------------------------------------------------
let cachedToken = null;
async function getIamToken() {
    const now = Date.now();
    if (cachedToken && now < cachedToken.expiresAt - 60_000) {
        return cachedToken.value;
    }
    const res = await fetch("https://iam.cloud.ibm.com/identity/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ibm:params:oauth:grant-type:apikey",
            apikey: API_KEY,
        }),
    });
    if (!res.ok) {
        throw new Error(`IAM token request failed: ${res.status} ${res.statusText}`);
    }
    const data = (await res.json());
    cachedToken = {
        value: data.access_token,
        expiresAt: now + data.expires_in * 1000,
    };
    return cachedToken.value;
}
// ---------------------------------------------------------------------------
// Generic Orchestrate API helper
// ---------------------------------------------------------------------------
async function orchestrateRequest(method, path, body) {
    const token = await getIamToken();
    const url = `${INSTANCE_URL.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`Orchestrate API error ${res.status}: ${text}`);
    }
    return text ? JSON.parse(text) : null;
}
// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------
const server = new McpServer({ name: "watsonx-orchestrate", version: "0.1.0" });
// --- Tool: list agents ---
server.registerTool("list_agents", {
    description: "List all agents available in your watsonx Orchestrate instance.",
    inputSchema: z.object({}),
}, async () => {
    try {
        const data = await orchestrateRequest("GET", "/v1/orchestrate/agents");
        return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
    }
    catch (error) {
        return {
            content: [
                {
                    type: "text",
                    text: `Failed to list agents: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }
});
// --- Tool: get agent details ---
server.registerTool("get_agent", {
    description: "Get details for a specific watsonx Orchestrate agent by ID.",
    inputSchema: z.object({
        agent_id: z.string().describe("The ID of the agent to retrieve."),
    }),
}, async ({ agent_id }) => {
    try {
        const data = await orchestrateRequest("GET", `/v1/orchestrate/agents/${agent_id}`);
        return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
    }
    catch (error) {
        return {
            content: [
                {
                    type: "text",
                    text: `Failed to get agent ${agent_id}: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }
});
// --- Tool: chat with an agent ---
server.registerTool("chat_with_agent", {
    description: "Send a message to a watsonx Orchestrate agent and get a response.",
    inputSchema: z.object({
        agent_id: z.string().describe("The ID of the agent to chat with."),
        message: z.string().describe("The user message to send to the agent."),
        session_id: z
            .string()
            .optional()
            .describe("Optional session ID to continue an existing conversation. Omit to start a new one."),
    }),
}, async ({ agent_id, message, session_id }) => {
    try {
        const payload = {
            input: { text: message },
        };
        if (session_id) {
            payload.session_id = session_id;
        }
        const data = await orchestrateRequest("POST", `/v1/orchestrate/agents/${agent_id}/chat`, payload);
        return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
    }
    catch (error) {
        return {
            content: [
                {
                    type: "text",
                    text: `Failed to chat with agent ${agent_id}: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }
});
// --- Tool: list agent sessions ---
server.registerTool("list_sessions", {
    description: "List active sessions for a watsonx Orchestrate agent.",
    inputSchema: z.object({
        agent_id: z.string().describe("The ID of the agent."),
    }),
}, async ({ agent_id }) => {
    try {
        const data = await orchestrateRequest("GET", `/v1/orchestrate/agents/${agent_id}/sessions`);
        return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
    }
    catch (error) {
        return {
            content: [
                {
                    type: "text",
                    text: `Failed to list sessions for agent ${agent_id}: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
            isError: true,
        };
    }
});
// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("watsonx-orchestrate MCP server running on stdio");
}
main().catch((error) => {
    console.error("Fatal error:", error);
    process.exit(1);
});
