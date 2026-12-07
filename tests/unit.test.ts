import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	getMaxTypos,
	getInOrderBonus,
	minPrefixLevenshteinDistance,
	fuzzyMatch,
	findBestFuzzyMatchRange,
	getPartialHighlightSegments
} from '../src/search';
import {
	parseExcludeFolders,
	isPathExcluded,
	extractGeminiResponseText,
	parseGeminiJsonResponse
} from '../src/utils';

describe('search: getMaxTypos', () => {
	it('returns expected typo allowance by term length', () => {
		assert.equal(getMaxTypos(0), 0);
		assert.equal(getMaxTypos(1), 0);
		assert.equal(getMaxTypos(2), 0);
		assert.equal(getMaxTypos(3), 1);
		assert.equal(getMaxTypos(5), 1);
		assert.equal(getMaxTypos(6), 2);
		assert.equal(getMaxTypos(12), 2);
	});
});

describe('search: minPrefixLevenshteinDistance', () => {
	it('computes exact prefix matches as 0', () => {
		assert.equal(minPrefixLevenshteinDistance('obsidian', 'obs'), 0);
		assert.equal(minPrefixLevenshteinDistance('catalog', 'cat'), 0);
		assert.equal(minPrefixLevenshteinDistance('exact', 'exact'), 0);
	});

	it('computes prefix typos accurately', () => {
		assert.equal(minPrefixLevenshteinDistance('obsidian', 'obsidan'), 1);
		assert.equal(minPrefixLevenshteinDistance('kubernetes', 'kubrnetes'), 1);
		assert.equal(minPrefixLevenshteinDistance('configuration', 'conflgurat'), 1);
		assert.equal(minPrefixLevenshteinDistance('ca', 'cat'), 1);
	});

	it('does not treat mid-word substrings as prefix matches', () => {
		// "education" contains "cat" mid-word, NOT as a prefix
		assert.ok(minPrefixLevenshteinDistance('education', 'cat', 1) > 1);
		assert.equal(minPrefixLevenshteinDistance('education', 'cat'), 3);
	});

	it('handles empty inputs and maxDist pruning', () => {
		assert.equal(minPrefixLevenshteinDistance('hello', ''), 0);
		assert.equal(minPrefixLevenshteinDistance('', 'abc'), 3);
		assert.ok(minPrefixLevenshteinDistance('a', 'abcd', 1) > 1);
	});
});

describe('search: fuzzyMatch', () => {
	it('prioritizes word-boundary exact matches over mid-word substrings', () => {
		const boundary = fuzzyMatch('hello world', 'world');
		const midWord = fuzzyMatch('hello underworld', 'world');
		assert.equal(boundary.matches, true);
		assert.equal(midWord.matches, true);
		assert.ok(boundary.score > midWord.score);
	});

	it('grants word-boundary bonus if a later occurrence is at a word boundary', () => {
		const both = fuzzyMatch('uncat and cat', 'cat');
		const boundaryOnly = fuzzyMatch('cat', 'cat');
		assert.equal(both.score, boundaryOnly.score);
	});

	it('matches prefix typos within allowance and rejects excess typos', () => {
		assert.equal(fuzzyMatch('kubernetes cluster', 'kubrnetes').matches, true);
		// Exact mid-word substring still matches ("edu[cat]ion")
		assert.equal(fuzzyMatch('education system', 'cat').matches, true);
		// Typo of a mid-word substring must NOT falsely match as a word prefix
		assert.equal(fuzzyMatch('education system', 'cbt').matches, false);
		// Queries shorter than 3 chars require exact substring match
		assert.equal(fuzzyMatch('cat', 'cx').matches, false);
	});

	it('supports Unicode letters and numbers', () => {
		assert.equal(fuzzyMatch('visiting the café today', 'cafe').matches, true);
		assert.equal(fuzzyMatch('überraschung', 'uberraschung').matches, true);
		const range = findBestFuzzyMatchRange('visiting the café today', 'cafe');
		assert.deepEqual(range, { start: 13, end: 17 });
	});
});

describe('search: getPartialHighlightSegments', () => {
	it('preserves exact partial highlighting spans (matching media/fuzzy.png)', () => {
		const segments = getPartialHighlightSegments('Network Load Balancer.md', ['network', 'load', 'balanc']);
		assert.deepEqual(segments, [
			{ text: 'Network', highlighted: true },
			{ text: ' ', highlighted: false },
			{ text: 'Load', highlighted: true },
			{ text: ' ', highlighted: false },
			{ text: 'Balanc', highlighted: true },
			{ text: 'er.md', highlighted: false }
		]);
	});

	it('highlights prefix typo matches partially', () => {
		const segments = getPartialHighlightSegments('Kubernetes cluster setup', ['kubrnetes']);
		assert.deepEqual(segments, [
			{ text: 'Kubernetes', highlighted: true },
			{ text: ' cluster setup', highlighted: false }
		]);
	});

	it('handles empty text and empty terms safely', () => {
		assert.deepEqual(getPartialHighlightSegments('', ['abc']), []);
		assert.deepEqual(getPartialHighlightSegments('hello', []), [{ text: 'hello', highlighted: false }]);
	});
});

describe('search: getInOrderBonus', () => {
	it('returns 20 when terms appear in order and 0 when out of order', () => {
		assert.equal(getInOrderBonus('alpha beta gamma', ['alpha', 'gamma']), 20);
		assert.equal(getInOrderBonus('alpha beta gamma', ['gamma', 'alpha']), 0);
		assert.equal(getInOrderBonus('alpha', ['alpha']), 0);
	});

	it('handles repeated terms appearing before and after an earlier query term', () => {
		assert.equal(getInOrderBonus('foo bar foo baz', ['bar', 'foo']), 20);
		assert.equal(getInOrderBonus('test and test', ['test', 'test']), 20);
		assert.equal(getInOrderBonus('test only once', ['test', 'test']), 0);
	});
});

describe('utils: folder exclusion', () => {
	it('normalizes slashes, case, and whitespace', () => {
		const excluded = parseExcludeFolders(' /Templates/ , archives/,  Daily/Notes  ');
		assert.deepEqual(excluded, ['templates', 'archives', 'daily/notes']);

		assert.equal(isPathExcluded('Templates/weekly.md', excluded), true);
		assert.equal(isPathExcluded('archives/2025/log.md', excluded), true);
		assert.equal(isPathExcluded('daily/notes/today.md', excluded), true);
		assert.equal(isPathExcluded('templates-extra/a.md', excluded), false);
		assert.equal(isPathExcluded('notes/main.md', excluded), false);
	});
});

describe('utils: Gemini response parsing', () => {
	it('filters out thinking parts and joins remaining text parts', () => {
		const text = extractGeminiResponseText({
			candidates: [
				{
					content: {
						parts: [
							{ thought: true, text: 'Internal reasoning step...' },
							{ text: '{"answer":"Hello ' },
							{ text: 'world","references":[]}' }
						]
					}
				}
			]
		});
		assert.equal(text, '{"answer":"Hello world","references":[]}');
	});

	it('falls back cleanly when response has no candidates', () => {
		assert.equal(extractGeminiResponseText({}), 'No response from Gemini.');
		assert.equal(extractGeminiResponseText(null), 'No response from Gemini.');
	});

	it('parses raw and fenced JSON payloads', () => {
		const raw = parseGeminiJsonResponse('{"answer":"ok","references":[{"path":"a.md","line":3}]}');
		assert.deepEqual(raw, { answer: 'ok', references: [{ path: 'a.md', line: 3 }] });

		const fenced = parseGeminiJsonResponse('  ```json\n{"answer":"hi","references":[]}\n```  ');
		assert.deepEqual(fenced, { answer: 'hi', references: [] });

		const plainFence = parseGeminiJsonResponse('```\n{"answer":"hi"}\n```');
		assert.deepEqual(plainFence, { answer: 'hi', references: [] });

		assert.equal(parseGeminiJsonResponse('not json at all'), null);
	});
});
