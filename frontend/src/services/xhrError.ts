import { apiActionErrorFromPayload } from './apiActionError';
import { tr } from '../i18n/runtime';

export function parseXhrError(xhr: XMLHttpRequest) {
    let payload: unknown;
    try { payload = JSON.parse(xhr.responseText); } catch { /* 反向代理可能返回纯文本。 */ }
    return apiActionErrorFromPayload(
        { status: xhr.status, headers: { get: name => xhr.getResponseHeader(name) } },
        payload,
        tr('errors.services.upload.statusFailed', { status: xhr.status }),
    );
}
