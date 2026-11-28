/**
 * Only a previously validated ClassFlow request can override the usual
 * post-login workspace. The browser-provided redirect is never trusted here.
 */
export function takeClassFlowLoginReturn(session: Record<string, any>) {
    const pending = session.classFlowReturn;
    if (!pending) return '';
    session.classFlowReturn = null;
    return pending.expires > Date.now() && typeof pending.path === 'string'
        && pending.path.startsWith('/classflow/authorize?') ? pending.path : '';
}
