/**
 * `/api/shell/files/get` — the Files app's `get` operation (issue #455).
 *
 * `get` — one 64 KiB range of a file, base64, with that range's SHA-256 and
 * the whole file's size. The app pages a preview or a download with it; the
 * route itself never streams an unbounded body.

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

export const POST = filesRoute('get');
