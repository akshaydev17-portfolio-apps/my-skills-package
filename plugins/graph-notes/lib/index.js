import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  apply as skillApply,
  Config as skillConfig,
  inject as skillInject,
  name as skillName,
} from "@deepseek-ai/dsh-skill-filesystem";
import {
  apply as mcpApply,
  Config as mcpConfig,
  inject as mcpInject,
  name as mcpName,
} from "@deepseek-ai/dsh-mcp-client";

export const name = "graph-notes";
export const inject = ["skills", "tools"];

const SkillFilesystem = {
  name: skillName,
  inject: skillInject,
  Config: skillConfig,
  apply: skillApply,
};

const McpClient = {
  name: mcpName,
  inject: mcpInject,
  Config: mcpConfig,
  apply: mcpApply,
};

export async function apply(ctx) {
  const root = dirname(fileURLToPath(import.meta.url));
  const skillsDir = join(root, "..", "skills");
  const serverDir = join(root, "..", "server");

  ctx.plugin(SkillFilesystem, {
    providerName: "graph-notes",
    includeDefaultRoots: false,
    customSkillDirs: [skillsDir],
  });

  // Wait for the server's tools: a one-shot (headless) session starts as soon as this returns.
  await ctx.plugin(McpClient, {
    transport: "stdio",
    serverName: "graph-notes",
    command: "uv",
    args: ["run", "--quiet", "--frozen", "--no-dev", "--project", serverDir, "graph-notes-mcp"],
  });
}
