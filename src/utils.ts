export function parseExcludeFolders(excludeFoldersStr: string): string[] {
	if (!excludeFoldersStr) return [];
	return excludeFoldersStr
		.split(',')
		.map(f => f.trim().replace(/^\/+|\/+$/g, '').toLowerCase())
		.filter(f => f.length > 0);
}

export function isPathExcluded(path: string, excludedFolders: readonly string[]): boolean {
	if (excludedFolders.length === 0) return false;
	const lowerPath = path.replace(/^\/+/, '').toLowerCase();
	for (const folder of excludedFolders) {
		if (lowerPath === folder || lowerPath.startsWith(folder + '/')) {
			return true;
		}
	}
	return false;
}

export interface GeminiResponsePart {
	text?: string;
	thought?: boolean;
}

export interface GeminiGenerateContentResponse {
	candidates?: {
		content?: {
			parts?: GeminiResponsePart[];
		};
	}[];
}

export function extractGeminiResponseText(data: GeminiGenerateContentResponse | null | undefined): string {
	const parts = data?.candidates?.[0]?.content?.parts;
	if (!parts || parts.length === 0) {
		return 'No response from Gemini.';
	}

	// Filter out model thinking/thought parts (e.g. Gemini 4 Neon) and join remaining text parts
	const answerParts = parts
		.filter((part): part is GeminiResponsePart & { text: string } => !part.thought && typeof part.text === 'string')
		.map(part => part.text);

	if (answerParts.length > 0) {
		return answerParts.join('');
	}

	// Fallback if all parts were flagged or non-standard
	const anyText = parts
		.filter((part): part is GeminiResponsePart & { text: string } => typeof part.text === 'string')
		.map(part => part.text)
		.join('');

	return anyText || 'No response from Gemini.';
}

export interface ParsedGeminiPayload {
	answer: string;
	references: { path?: string; line?: number }[];
}

export function parseGeminiJsonResponse(response: string): ParsedGeminiPayload | null {
	const trimmed = response.trim();
	const cleanResponse = trimmed
		.replace(/^```(?:json)?\s*/i, '')
		.replace(/\s*```$/, '')
		.trim();

	try {
		const parsed = JSON.parse(cleanResponse) as {
			answer?: unknown;
			references?: unknown;
		};
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}
		const answer = typeof parsed.answer === 'string' ? parsed.answer : '';
		const references = Array.isArray(parsed.references)
			? (parsed.references as { path?: string; line?: number }[])
			: [];
		return { answer, references };
	} catch {
		return null;
	}
}
