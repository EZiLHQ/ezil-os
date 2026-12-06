export type PlaywrightMcpTool = {
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties?: Record<string, object>; required?: string[]; additionalProperties?: boolean } & Record<string, unknown>;
    annotations?: Record<string, unknown>;
} & Record<string, unknown>;
export type PlaywrightMcpCapability = 'vision';

export const PLAYWRIGHT_MCP_CONTRACT_VERSION: 'playwright-mcp/0.0.86+ezil.1';
export const PLAYWRIGHT_MCP_PIN: Readonly<{
    package: '@playwright/mcp'; version: string; integrity: string; core: 'playwright-core'; coreVersion: string; coreIntegrity: string;
}>;
export const PLAYWRIGHT_MCP_MATCHED: readonly string[];
export const PLAYWRIGHT_MCP_SCOPED: readonly string[];
export const PLAYWRIGHT_MCP_STRIPPED: Readonly<Record<string, readonly string[]>>;
export const PLAYWRIGHT_MCP_OPT_IN: Readonly<Record<PlaywrightMcpCapability, readonly string[]>>;
export const PLAYWRIGHT_MCP_OMITTED: Readonly<Record<string, string>>;
export function playwrightMcpToolNames(capabilities?: readonly string[]): string[];
export function playwrightMcpTools(capabilities?: readonly string[]): PlaywrightMcpTool[];
export function playwrightMcpCall(name: unknown, value: unknown, capabilities?: readonly string[]):
    { name: string; arguments: Record<string, unknown>; error?: undefined } | { error: string; name?: undefined; arguments?: undefined };
