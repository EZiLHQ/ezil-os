import { env } from '@/env';
import { cookieSessionUser } from '@/server/api/oauth-client-token';
import { db } from '@/server/db';
import { feedbackAdminQueries, handleFeedbackScreenshot } from '@/server/feedback/admin-queries';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
    const supabase = await createClient();
    // The one OS API route outside `createTRPCContext`: the same refusal of an app's OAuth token in the cookie.
    const user = await cookieSessionUser(supabase);
    return handleFeedbackScreenshot(req, {
        user,
        allowList: env.FEEDBACK_ADMIN_EMAILS,
        ...feedbackAdminQueries(db),
    });
}
