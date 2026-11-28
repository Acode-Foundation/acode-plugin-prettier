// Keep offsets tied to the captured document, not whichever tab is now active.
export function positionToOffset(code, position) {
    const lines = code.split(/(\r\n|\r|\n)/);
    let offset = 0;
    for (let row = 0; row < position.row; row++) {
        offset += (lines[row * 2]?.length || 0) + (lines[row * 2 + 1]?.length || 0);
    }
    return Math.min(code.length, offset + position.column);
}

export function offsetToPosition(code, offset) {
    const lines = code.slice(0, Math.max(0, Math.min(offset, code.length))).split(/\r\n|\r|\n/);
    return { row: lines.length - 1, column: lines[lines.length - 1].length };
}

export function getSelection(file, editor) {
    const { session } = file;
    if (session.selection?.main) {
        // CodeMirror updates its live selection before the cached file session.
        const state = editor.state || session;
        const { from, to, head } = state.selection.main;
        const position = offset => {
            const line = state.doc.lineAt(offset);
            return { row: line.number - 1, column: offset - line.from };
        };
        return { cursor: position(head), range: from === to ? null : { start: position(from), end: position(to) } };
    }
    const selection = editor.getSelection();
    return { cursor: editor.getCursorPosition(), range: selection.isEmpty() ? null : selection.getRange() };
}

export function moveCursor(file, position) {
    const { session } = file;
    if (session.selection?.moveCursorToPosition) {
        session.selection.moveCursorToPosition(position);
        return;
    }
    const line = session.doc.line(Math.max(1, Math.min(position.row + 1, session.doc.lines)));
    const anchor = line.from + Math.max(0, Math.min(position.column, line.length));
    if (editorManager.activeFile === file) {
        editorManager.editor.dispatch({ selection: { anchor } });
    } else {
        file.session = session.update({ selection: { anchor } }).state;
    }
}

// Preserve folds, marks and unaffected text by applying only the changed span.
export function replaceChangedText(session, before, after) {
    if (before === after) return;
    let start = 0;
    let oldEnd = before.length;
    let newEnd = after.length;
    while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
    // Never split a CRLF pair or UTF-16 surrogate pair at an edit boundary.
    const splitsPair = (text, index) => index > 0 && (
        (text[index - 1] === '\r' && text[index] === '\n')
        || (/[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index] || ''))
    );
    if (splitsPair(before, start) || splitsPair(after, start)) start--;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }
    if (splitsPair(before, oldEnd) || splitsPair(after, newEnd)) {
        oldEnd++;
        newEnd++;
    }
    session.replace({ start: offsetToPosition(before, start), end: offsetToPosition(before, oldEnd) }, after.slice(start, newEnd));
}
