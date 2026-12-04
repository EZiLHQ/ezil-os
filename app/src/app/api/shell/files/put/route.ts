/**
 * `/api/shell/files/put` — the Files app's `put` operation (issue #455).
 *
 * `put` — one chunk of an upload: `create` for the first chunk, `append` for
 * the rest, each carrying its own SHA-256 so a corrupted chunk is refused
 * before it is written. Nothing is written above the documented 8 MiB cap
 * (413).

 * A TRANSPORT only: authentication is `createTRPCContext`, the work goes
 * through `cloudflareGuacamole.files` (`appRouter.createCaller`), and that
 * procedure resolves the computer FROM THE CALLER. No computer id, sandbox
 * name or absolute path is accepted from the browser.
 */
import { filesRoute } from '@/server/shell/files-route';

/**
 * `maxDuration` is NOT inherited from any platform default (docs/PLATFORM-NOTES.md
 * §13): a chunked upload to a cold computer can take minutes across its many
 * requests, and the Worker's own mutation budget is 60 s per request.
 */
export const maxDuration = 35;

export const POST = filesRoute('put');
