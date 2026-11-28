import { formatCode } from './format';

self.onmessage = async ({ data }) => {
    const { requestId, code, cursorOptions } = data;
    try {
        const res = await formatCode({ code, cursorOptions });
        self.postMessage({ requestId, res });
    } catch (error) {
        // Error properties are not reliably structured-cloned by every WebView.
        self.postMessage({ requestId, error: { message: error.message } });
    }
};
