/**
 * `/api/shell/files/stat` — the Files app's `stat` operation (issue #455).
 *
 * `stat` — one path's kind, size, mtime and mode, and its SHA-256 when the
 * caller asks (`sha256: true`). This is how the app confirms an upload landed
 * and how it notices a file changed under a preview.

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

export const POST = filesRoute('stat');
