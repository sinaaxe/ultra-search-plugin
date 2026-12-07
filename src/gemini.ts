import { App, TFile, requestUrl, Notice } from 'obsidian';
import type UltraSearchPlugin from './main';
import type { ChatReference } from './types';
import {
	extractGeminiResponseText,
	parseGeminiJsonResponse,
	type GeminiGenerateContentResponse
} from './utils';

export async function gatherContext(
	app: App,
	plugin: UltraSearchPlugin,
	mode: 'file' | 'folder' | 'vault',
	includeReferences: boolean
): Promise<string> {
	const activeFile = app.workspace.getActiveFile();
	const fileSet = new Set<TFile>();

	if (mode === 'file') {
		if (!activeFile) {
			throw new Error('No active file is open. Open a note or switch context mode to Entire Vault.');
		}
		fileSet.add(activeFile);
	} else if (mode === 'folder') {
		if (!activeFile || !activeFile.parent) {
			throw new Error('No active folder available. Open a note or switch context mode to Entire Vault.');
		}
		const folderPath = activeFile.parent.path;
		for (const file of app.vault.getMarkdownFiles()) {
			if (file.parent?.path === folderPath) {
				fileSet.add(file);
			}
		}
	} else {
		for (const file of app.vault.getMarkdownFiles()) {
			fileSet.add(file);
		}
	}

	if (includeReferences) {
		const initialFiles = Array.from(fileSet);
		for (const file of initialFiles) {
			const cache = app.metadataCache.getFileCache(file);
			if (cache?.links) {
				for (const link of cache.links) {
					const targetFile = app.metadataCache.getFirstLinkpathDest(link.link, file.path);
					if (targetFile instanceof TFile) {
						fileSet.add(targetFile);
					}
				}
			}
		}
	}

	const filesToRead = Array.from(fileSet).filter(
		file => !plugin.isFolderExcluded(file.path)
	);

	const chunks: string[] = [];
	const batchSize = 50;

	for (let i = 0; i < filesToRead.length; i += batchSize) {
		const batch = filesToRead.slice(i, i + batchSize);
		const batchResults = await Promise.all(batch.map(async (file) => {
			try {
				const content = await app.vault.cachedRead(file);
				const lines = content.split(/\r?\n/);
				const formattedLines = lines.map((line, idx) => `${idx + 1}: ${line}`).join('\n');
				return `\n--- File: ${file.path} ---\n${formattedLines}\n`;
			} catch (e) {
				console.error(`Failed to read file for context: ${file.path}`, e);
				return '';
			}
		}));

		for (const chunk of batchResults) {
			if (chunk) chunks.push(chunk);
		}
	}

	return chunks.join('');
}

const RESPONSE_SCHEMA = {
	type: 'object',
	properties: {
		answer: {
			type: 'string',
			description: 'Your detailed markdown answer here with explanations'
		},
		references: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					path: {
						type: 'string',
						description: 'relative file path of the referenced markdown file (e.g. folder/note.md)'
					},
					line: {
						type: 'integer',
						description: 'line number of the referenced text inside the markdown file (1-indexed)'
					}
				},
				required: ['path']
			},
			description: 'List of referenced notes and lines'
		}
	},
	required: ['answer', 'references']
};

export async function callGeminiChatAPI(
	contents: { role: 'user' | 'model'; parts: { text: string }[] }[],
	systemInstruction: string,
	apiKey: string,
	model: string,
	enableGoogleSearch?: boolean
): Promise<string> {
	const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

	const body: {
		contents: typeof contents;
		systemInstruction: {
			parts: { text: string }[];
		};
		generationConfig: {
			responseMimeType: string;
			responseSchema: typeof RESPONSE_SCHEMA;
		};
		tools?: {
			google_search: Record<string, unknown>;
		}[];
	} = {
		contents,
		systemInstruction: {
			parts: [{
				text: systemInstruction
			}]
		},
		generationConfig: {
			responseMimeType: 'application/json',
			responseSchema: RESPONSE_SCHEMA
		}
	};

	if (enableGoogleSearch) {
		body.tools = [
			{
				google_search: {}
			}
		];
	}

	const response = await requestUrl({
		url,
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': apiKey
		},
		body: JSON.stringify(body),
		throw: false
	});

	if (response.status !== 200) {
		let errorMsg = response.text;
		try {
			const errorJson = response.json as { error?: { message?: string } };
			if (errorJson?.error?.message) {
				errorMsg = errorJson.error.message;
			}
		} catch {
			// Ignore JSON parse errors
		}
		throw new Error(`API Error (${response.status}): ${errorMsg}`);
	}

	const data = response.json as GeminiGenerateContentResponse;
	return extractGeminiResponseText(data);
}

export async function performGeminiChat(
	app: App,
	plugin: UltraSearchPlugin,
	history: { role: 'user' | 'model'; parts: { text: string }[] }[],
	query: string,
	contextMode: 'file' | 'folder' | 'vault',
	includeReferences: boolean,
	apiKey: string,
	model: string,
	enableGoogleSearch?: boolean
): Promise<{ answer: string; references: ChatReference[] }> {
	const contextText = await gatherContext(app, plugin, contextMode, includeReferences);

	if (contextText.length > 500000) {
		new Notice('Warning: Context is very large. This may exceed API token limits or take a long time.');
	}

	const systemInstruction = `You are a helpful assistant. Answer the user's question using the provided context.`;

	const queryWithContext = `Context:
${contextText}

Question: ${query}`;

	const contents = [
		...history,
		{
			role: 'user' as const,
			parts: [{ text: queryWithContext }]
		}
	];

	const response = await callGeminiChatAPI(contents, systemInstruction, apiKey, model, enableGoogleSearch);
	const responseObj = parseGeminiJsonResponse(response);
	if (!responseObj) {
		return { answer: response, references: [] };
	}

	const answer = responseObj.answer;
	const references: ChatReference[] = [];
	const seenRefs = new Set<string>();

	for (const ref of responseObj.references) {
		if (!ref.path) continue;

		const validLine =
			typeof ref.line === 'number' && Number.isInteger(ref.line) && ref.line >= 1
				? ref.line
				: undefined;

		const refKey = `${ref.path}::${validLine !== undefined ? validLine : ''}`;
		if (seenRefs.has(refKey)) continue;
		seenRefs.add(refKey);

		const abstractFile = app.vault.getAbstractFileByPath(ref.path);
		if (abstractFile instanceof TFile) {
			references.push({
				type: validLine !== undefined ? 'line' : 'file',
				path: ref.path,
				title: abstractFile.name,
				lineNumber: validLine
			});
		}
	}

	return { answer, references };
}
