/**
 * `/api/shell/files/move` — the Files app's `move` operation (issue #455).
 *
 * `move` — rename one path, optionally into the other root (`toRoot`), which
 * the Worker performs as a copy-then-remove. An existing destination is
 * refused; nothing is overwritten.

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
export const maxDuration = 75;

export const POST = filesRoute('move');
