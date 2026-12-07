import { App, MarkdownView, TFile } from 'obsidian';

export async function openFileAtLine(
	app: App,
	file: TFile,
	lineNumber: number | undefined,
	openInNewLeaf: boolean
): Promise<void> {
	const leaf = app.workspace.getLeaf(openInNewLeaf);
	await leaf.openFile(file, { state: { mode: 'source' } });

	if (lineNumber === undefined || !Number.isFinite(lineNumber) || lineNumber < 1) {
		return;
	}

	const setEditorCursor = (): boolean => {
		const view = leaf.view;
		if (view instanceof MarkdownView) {
			const editor = view.editor;
			const lastLine = Math.max(0, editor.lastLine());
			const targetLine = Math.max(0, Math.min(Math.floor(lineNumber) - 1, lastLine));
			const pos = { line: targetLine, ch: 0 };
			editor.setCursor(pos);
			editor.scrollIntoView({ from: pos, to: pos }, true);
			editor.focus();
			return true;
		}
		return false;
	};

	if (!setEditorCursor()) {
		window.setTimeout(() => {
			setEditorCursor();
		}, 50);
	}
}
