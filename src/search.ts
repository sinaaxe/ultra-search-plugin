import type { TFile } from 'obsidian';

export interface SearchResult {
	type: 'line' | 'file';
	file: TFile;
	lineNumber?: number;
	text: string;
	score: number;
}

export interface HighlightSegment {
	text: string;
	highlighted: boolean;
}

const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}]/u;

// Reusable DP buffers to avoid per-word heap allocations during fuzzy search
let dpPrev = new Int32Array(256);
let dpCurr = new Int32Array(256);

function ensureDpCapacity(needed: number): void {
	if (dpPrev.length < needed) {
		const nextSize = Math.max(needed, dpPrev.length * 2);
		dpPrev = new Int32Array(nextSize);
		dpCurr = new Int32Array(nextSize);
	}
}

export function isWordChar(str: string, index: number): boolean {
	const code = str.charCodeAt(index);
	// Fast path for ASCII letters & digits
	if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90)) {
		return true;
	}
	if (code < 128) {
		return false;
	}
	const cp = str.codePointAt(index);
	return cp !== undefined && UNICODE_WORD_CHAR_RE.test(String.fromCodePoint(cp));
}

// Helper to determine allowed typos based on word length
export function getMaxTypos(len: number): number {
	if (len >= 3 && len <= 5) return 1;
	if (len >= 6) return 2;
	return 0;
}

// Helper to check if terms appear in order within the text to apply a bonus
export function getInOrderBonus(textLower: string, terms: string[]): number {
	if (terms.length <= 1) return 0;
	let searchFrom = 0;
	for (const term of terms) {
		const idx = textLower.indexOf(term, searchFrom);
		if (idx === -1) {
			return 0;
		}
		searchFrom = idx + 1;
	}
	return 20;
}

// Zero-allocation slice-based Prefix Levenshtein Distance with length pruning & row early-exit
export function minPrefixLevenshteinDistanceSlice(
	text: string,
	wordStart: number,
	wordEnd: number,
	query: string,
	maxDist = Infinity
): number {
	const qLen = query.length;
	const wordLen = wordEnd - wordStart;
	if (qLen === 0) return 0;
	if (wordLen === 0) return qLen;

	// Matching query requires at least (qLen - wordLen) insertions if word is shorter than query
	if (qLen - wordLen > maxDist) {
		return maxDist + 1;
	}

	// Any prefix longer than qLen + maxDist requires > maxDist deletions
	const effectiveWordLen = maxDist === Infinity ? wordLen : Math.min(wordLen, qLen + maxDist);
	ensureDpCapacity(effectiveWordLen + 1);

	let prev = dpPrev;
	let curr = dpCurr;

	for (let j = 0; j <= effectiveWordLen; j++) {
		prev[j] = j;
	}

	for (let i = 1; i <= qLen; i++) {
		const qCode = query.charCodeAt(i - 1);
		curr[0] = i;
		let rowMin = i;

		for (let j = 1; j <= effectiveWordLen; j++) {
			const cost = qCode === text.charCodeAt(wordStart + j - 1) ? 0 : 1;
			const del = prev[j]! + 1;
			const ins = curr[j - 1]! + 1;
			const sub = prev[j - 1]! + cost;

			let val = del < ins ? del : ins;
			if (sub < val) val = sub;

			curr[j] = val;
			if (val < rowMin) rowMin = val;
		}

		// Row minimum is monotonically non-decreasing; abort if bound already exceeded
		if (rowMin > maxDist) {
			return maxDist + 1;
		}

		const temp = prev;
		prev = curr;
		curr = temp;
	}

	let best = prev[0]!;
	for (let j = 1; j <= effectiveWordLen; j++) {
		const v = prev[j]!;
		if (v < best) best = v;
	}

	return best;
}

// Prefix Levenshtein Distance for typo-tolerant word prefix matching
export function minPrefixLevenshteinDistance(word: string, query: string, maxDist = Infinity): number {
	return minPrefixLevenshteinDistanceSlice(word, 0, word.length, query, maxDist);
}

// Word-level typo-tolerant fuzzy match with scoring
export function fuzzyMatch(textLower: string, queryLower: string): { matches: boolean; score: number } {
	const qLen = queryLower.length;
	if (qLen === 0) return { matches: true, score: 0 };

	// Exact substring matches get highest score
	let subIdx = textLower.indexOf(queryLower);
	if (subIdx !== -1) {
		let score = 80 + qLen * 2;
		// Check if any occurrence starts at a word boundary
		while (subIdx !== -1) {
			if (subIdx === 0 || !isWordChar(textLower, subIdx - 1)) {
				score += 15;
				break;
			}
			subIdx = textLower.indexOf(queryLower, subIdx + 1);
		}
		return { matches: true, score };
	}

	const maxTypos = getMaxTypos(qLen);
	if (maxTypos === 0) {
		return { matches: false, score: 0 };
	}

	let bestDist = maxTypos + 1;
	let wordStart = -1;
	const textLen = textLower.length;

	for (let i = 0; i <= textLen; i++) {
		const isWord = i < textLen && isWordChar(textLower, i);
		if (isWord) {
			if (wordStart === -1) wordStart = i;
		} else if (wordStart !== -1) {
			const dist = minPrefixLevenshteinDistanceSlice(
				textLower,
				wordStart,
				i,
				queryLower,
				bestDist - 1
			);
			if (dist < bestDist) {
				bestDist = dist;
				// Exact match (dist === 0) was already checked via indexOf; 1 is optimal
				if (bestDist <= 1) break;
			}
			wordStart = -1;
		}
	}

	if (bestDist <= maxTypos) {
		const score = 50 - (bestDist * 10) + (qLen * 2);
		return { matches: true, score: Math.max(1, score) };
	}

	return { matches: false, score: 0 };
}

// Find the best prefix fuzzy match range in textLower for partial highlighting
export function findBestFuzzyMatchRange(
	textLower: string,
	termLower: string
): { start: number; end: number } | null {
	const maxTypos = getMaxTypos(termLower.length);
	if (maxTypos === 0) return null;

	let bestDist = maxTypos + 1;
	let matchStart = -1;
	let matchEnd = -1;
	let wordStart = -1;
	const textLen = textLower.length;

	for (let i = 0; i <= textLen; i++) {
		const isWord = i < textLen && isWordChar(textLower, i);
		if (isWord) {
			if (wordStart === -1) wordStart = i;
		} else if (wordStart !== -1) {
			const dist = minPrefixLevenshteinDistanceSlice(
				textLower,
				wordStart,
				i,
				termLower,
				bestDist - 1
			);
			if (dist < bestDist) {
				bestDist = dist;
				matchStart = wordStart;
				matchEnd = Math.min(i, wordStart + termLower.length + dist);
				if (bestDist <= 1) break;
			}
			wordStart = -1;
		}
	}

	if (matchStart !== -1 && matchEnd !== -1) {
		return { start: matchStart, end: matchEnd };
	}
	return null;
}

// Compute contiguous partial-highlight segments matching the original highlighter behavior
export function getPartialHighlightSegments(text: string, terms: readonly string[]): HighlightSegment[] {
	if (text.length === 0) return [];
	if (terms.length === 0) return [{ text, highlighted: false }];

	const highlighted = new Uint8Array(text.length);
	const lowerText = text.toLowerCase();

	for (const rawTerm of terms) {
		const term = rawTerm.toLowerCase();
		if (term.length === 0) continue;

		const subIdx = lowerText.indexOf(term);
		if (subIdx !== -1) {
			const end = Math.min(text.length, subIdx + term.length);
			for (let i = subIdx; i < end; i++) {
				highlighted[i] = 1;
			}
		} else {
			const range = findBestFuzzyMatchRange(lowerText, term);
			if (range) {
				const end = Math.min(text.length, range.end);
				for (let i = range.start; i < end; i++) {
					highlighted[i] = 1;
				}
			}
		}
	}

	const segments: HighlightSegment[] = [];
	let runStart = 0;
	let isHighlighted = highlighted[0] === 1;

	for (let i = 1; i <= text.length; i++) {
		const needHighlight = i < text.length ? highlighted[i] === 1 : !isHighlighted;
		if (needHighlight !== isHighlighted) {
			segments.push({
				text: text.slice(runStart, i),
				highlighted: isHighlighted
			});
			runStart = i;
			isHighlighted = needHighlight;
		}
	}

	return segments;
}
