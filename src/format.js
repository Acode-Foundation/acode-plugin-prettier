import * as prettier from 'prettier/standalone';
import plugins from './prettierPlugins';

export function formatCode({ code, cursorOptions }) {
    return prettier.formatWithCursor(code, { ...cursorOptions, plugins });
}
