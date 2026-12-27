import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Load .env from the repo root (next to build/), not from process.cwd(),
// since MCP clients spawn this server from arbitrary working directories.
loadEnv({
  path: join(dirname(fileURLToPath(import.meta.url)), "..", ".env"),
  quiet: true, // dotenv's banner goes to stdout, which corrupts MCP stdio framing
});
// Load .env from the project root (one level above build/), regardless of process cwd
// loadEnv({ path: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env"), quiet: true });
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerGmailTools } from "./tools/gmail.js";
import { registerDriveTools } from "./tools/drive.js";
import { registerAdminTools } from "./tools/admin.js";
import { registerSheetsTools } from "./tools/sheets.js";
import { registerDocsTools } from "./tools/docs.js";
import { registerCalendarTools } from "./tools/calendar.js";
import { registerSlidesTools } from "./tools/slides.js";

const server = new McpServer({
  name: "google-workspace",
  version: "1.0.0",
});

// Register all tools
registerGmailTools(server);
registerDriveTools(server);
registerAdminTools(server);
registerSheetsTools(server);
registerDocsTools(server);
registerCalendarTools(server);
registerSlidesTools(server);

// Connect via stdio transport
const transport = new StdioServerTransport();
await server.connect(transport);

console.error("Google Workspace MCP server running on stdio");
