export type BrowserToolOperation = 'open_url' | 'launch' | 'navigate' | 'snapshot' | 'click' | 'close';
export type BrowserSessionOperation = Exclude<BrowserToolOperation, 'open_url'>;
export type BrowserToolDefinition = {
    name: string;
    description: string;
    inputSchema: { type: 'object'; additionalProperties: false; required: string[]; properties: Record<string, object> };
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
};
export type BrowserToolCall = {
    operation: BrowserToolOperation;
    body: Record<string, unknown>;
    timeoutMs: number;
    sessionId?: string;
    origin?: string;
};
export type BrowserToolReceipt = { ok: boolean; runId: string } & Record<string, unknown>;

export const BROWSER_TOOLS_CONTRACT_VERSION: 'ezil-browser-tools/1';
export const browserOpenTool: BrowserToolDefinition;
export const browserSessionTools: ReadonlyArray<{ tool: BrowserToolDefinition; call: (value: unknown) => BrowserToolCall | undefined }>;
export const browserTools: readonly BrowserToolDefinition[];
export const BROWSER_SESSION_FIELDS: Readonly<Record<BrowserSessionOperation, readonly string[]>>;
export const BROWSER_TOOL_FAILURES: ReadonlySet<string>;
export const BROWSER_TOOL_STAGES: ReadonlySet<string>;
export function browserOpenInput(value: unknown): { url: string; timeoutMs: number } | undefined;
export function browserToolCall(name: unknown, value: unknown): BrowserToolCall | undefined;
export function browserToolReceipt(value: unknown, runId: string, call: BrowserToolCall): BrowserToolReceipt | undefined;
