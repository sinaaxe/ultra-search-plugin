import {
	Plugin,
	App,
	TFile,
	TFolder,
	TAbstractFile,
	SuggestModal,
	AbstractInputSuggest,
	Keymap,
	PluginSettingTab,
	Setting
} from 'obsidian';

import { UltraSearchSettings, DEFAULT_SETTINGS } from './settings';
import {
	SearchResult,
	fuzzyMatch,
	getInOrderBonus,
	getPartialHighlightSegments
} from './search';
import { UltraSearchChatView, CHAT_VIEW_TYPE } from './chatView';
import { openFileAtLine } from './navigation';
import { parseExcludeFolders, isPathExcluded } from './utils';

// Cached representation of a line
interface IndexedLine {
	text: string;
	lowerText: string;
	lineNumber: number;
}

// Cached representation of an indexed markdown file
interface IndexedFile {
	file: TFile;
	fileNameLower: string;
	lines: IndexedLine[];
}

// Insert a candidate into a descending-sorted top-K array
function insertTopResult(topResults: SearchResult[], candidate: SearchResult, maxResults: number): void {
	let lo = 0;
	let hi = topResults.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (topResults[mid]!.score >= candidate.score) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	topResults.splice(lo, 0, candidate);
	if (topResults.length > maxResults) {
		topResults.pop();
	}
}

// Core Plugin Class
export default class UltraSearchPlugin extends Plugin {
	settings: UltraSearchSettings = { ...DEFAULT_SETTINGS };
	index: Map<string, IndexedFile> = new Map();
	isIndexing = false;

	private excludedFolders: string[] = [];
	private indexBuildId = 0;
	private statusBarTimeoutId: number | null = null;
	private excludeRebuildTimeoutId: number | null = null;
	private isUnloaded = false;

	async onload() {
		this.isUnloaded = false;
		await this.loadSettings();

		// Add status bar indicator
		const statusBar = this.addStatusBarItem();
		statusBar.setText('UltraSearch: Initializing...');

		const isMdFile = (file: TAbstractFile): file is TFile =>
			file instanceof TFile && file.extension === 'md';

		// Index files and register vault event listeners once workspace layout is ready
		// (avoids Obsidian firing 'create' for every existing file during startup)
		this.app.workspace.onLayoutReady(() => {
			if (this.isUnloaded) return;

			this.registerEvent(this.app.vault.on('modify', (file) => {
				if (isMdFile(file)) void this.updateFileIndex(file);
			}));

			this.registerEvent(this.app.vault.on('create', (file) => {
				if (isMdFile(file)) void this.updateFileIndex(file);
			}));

			this.registerEvent(this.app.vault.on('delete', (file) => {
				if (isMdFile(file)) this.removeFileFromIndex(file.path);
			}));

			this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
				if (isMdFile(file)) {
					this.renameFileInIndex(file, oldPath);
				}
			}));

			void (async () => {
				statusBar.setText('UltraSearch: Indexing...');
				this.isIndexing = true;
				await this.buildIndex();
				this.isIndexing = false;
				if (this.isUnloaded) return;
				statusBar.setText('UltraSearch: Ready');
				// Remove the status bar item after a short delay
				this.statusBarTimeoutId = window.setTimeout(() => {
					this.statusBarTimeoutId = null;
					statusBar.remove();
				}, 5000);
			})();
		});

		// Ribbon icon for quick access
		this.addRibbonIcon('search', 'UltraSearch', () => {
			new UltraSearchModal(this.app, this).open();
		});

		// Command palette command
		this.addCommand({
			id: 'open',
			name: 'Open',
			callback: () => {
				new UltraSearchModal(this.app, this).open();
			}
		});

		// Register Chat View
		this.registerView(
			CHAT_VIEW_TYPE,
			(leaf) => new UltraSearchChatView(leaf, this)
		);

		// Ribbon icon for Chat panel
		this.addRibbonIcon('message-square', 'UltraSearch Chat', () => {
			void this.activateChatView();
		});

		// Command palette command for Chat panel
		this.addCommand({
			id: 'open-chat',
			name: 'Open Chat Panel',
			callback: () => {
				void this.activateChatView();
			}
		});

		// Settings tab registration
		this.addSettingTab(new UltraSearchSettingTab(this.app, this));
	}

	onunload() {
		this.isUnloaded = true;
		this.indexBuildId++;

		if (this.statusBarTimeoutId !== null) {
			window.clearTimeout(this.statusBarTimeoutId);
			this.statusBarTimeoutId = null;
		}
		if (this.excludeRebuildTimeoutId !== null) {
			window.clearTimeout(this.excludeRebuildTimeoutId);
			this.excludeRebuildTimeoutId = null;
		}
		this.index.clear();
	}

	async loadSettings() {
		const loadedData = (await this.loadData()) as Partial<UltraSearchSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loadedData);
		this.excludedFolders = parseExcludeFolders(this.settings.excludeFolders);
	}

	async saveSettings() {
		this.excludedFolders = parseExcludeFolders(this.settings.excludeFolders);
		await this.saveData(this.settings);
	}

	scheduleRebuildIndex(delayMs = 400) {
		if (this.excludeRebuildTimeoutId !== null) {
			window.clearTimeout(this.excludeRebuildTimeoutId);
		}
		this.excludeRebuildTimeoutId = window.setTimeout(() => {
			this.excludeRebuildTimeoutId = null;
			void this.buildIndex();
		}, delayMs);
	}

	// Folder exclusion utility using cached parsed exclusion list when possible
	isFolderExcluded(path: string, excludeFoldersStr?: string): boolean {
		if (excludeFoldersStr === undefined || excludeFoldersStr === this.settings.excludeFolders) {
			return isPathExcluded(path, this.excludedFolders);
		}
		return isPathExcluded(path, parseExcludeFolders(excludeFoldersStr));
	}

	// Reads and caches all markdown files in the vault (cancels any superseded concurrent build)
	async buildIndex() {
		const buildId = ++this.indexBuildId;
		const files = this.app.vault.getMarkdownFiles();
		this.index.clear();

		const batchSize = 100;
		for (let i = 0; i < files.length; i += batchSize) {
			if (buildId !== this.indexBuildId || this.isUnloaded) {
				return;
			}
			const batch = files.slice(i, i + batchSize);
			await Promise.all(batch.map(async (file) => {
				if (buildId !== this.indexBuildId || this.isUnloaded) {
					return;
				}
				if (this.isFolderExcluded(file.path)) {
					return;
				}
				await this.updateFileIndex(file, buildId);
			}));
		}
	}

	// Read and parse an individual file into our lines cache
	async updateFileIndex(file: TFile, expectedBuildId?: number) {
		if (this.isUnloaded) return;
		if (this.isFolderExcluded(file.path)) {
			this.index.delete(file.path);
			return;
		}
		try {
			const content = await this.app.vault.cachedRead(file);
			if (this.isUnloaded) return;
			if (expectedBuildId !== undefined && expectedBuildId !== this.indexBuildId) {
				return;
			}
			const lines: IndexedLine[] = [];
			const rawLines = content.split(/\r?\n/);
			for (let i = 0; i < rawLines.length; i++) {
				const text = rawLines[i]!.trim();
				if (text.length > 0) {
					lines.push({
						text,
						lowerText: text.toLowerCase(),
						lineNumber: i + 1
					});
				}
			}
			this.index.set(file.path, {
				file,
				fileNameLower: file.name.toLowerCase(),
				lines
			});
		} catch (e) {
			console.error(`[UltraSearch] Error reading file ${file.path}:`, e);
		}
	}

	renameFileInIndex(file: TFile, oldPath: string) {
		const existing = this.index.get(oldPath);
		this.index.delete(oldPath);

		if (this.isFolderExcluded(file.path)) {
			return;
		}

		if (existing) {
			this.index.set(file.path, {
				file,
				fileNameLower: file.name.toLowerCase(),
				lines: existing.lines
			});
		} else {
			void this.updateFileIndex(file);
		}
	}

	removeFileFromIndex(path: string) {
		this.index.delete(path);
	}

	async activateChatView() {
		const { workspace } = this.app;

		let leaf = workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({
					type: CHAT_VIEW_TYPE,
					active: true
				});
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
		}
	}
}

// Suggestion Modal Implementation
class UltraSearchModal extends SuggestModal<SearchResult> {
	plugin: UltraSearchPlugin;
	terms: string[] = [];

	// Performance state variables
	private searchTimeoutId: number | null = null;
	private activeResolve: ((value: SearchResult[]) => void) | null = null;
	private lastQuery = '';
	private lastResults: SearchResult[] = [];
	private footerEl: HTMLElement | null = null;

	constructor(app: App, plugin: UltraSearchPlugin) {
		super(app);
		this.plugin = plugin;
		this.setPlaceholder('Type to search...');
		this.emptyStateText = 'No matching results found.';
	}

	onClose() {
		super.onClose();
		if (this.searchTimeoutId !== null) {
			window.clearTimeout(this.searchTimeoutId);
			this.searchTimeoutId = null;
		}
		if (this.activeResolve) {
			this.activeResolve([]);
			this.activeResolve = null;
		}
		this.lastQuery = '';
		this.lastResults = [];
	}

	onOpen() {
		void super.onOpen();

		// Add footer color coding legend at the bottom of the modal window
		this.footerEl = this.modalEl.createDiv({ cls: 'ultra-search-footer' });

		this.footerEl.createSpan({ cls: 'ultra-search-legend-title', text: 'Search Types: ' });

		this.footerEl.createSpan({ cls: 'ultra-search-badge badge-line', text: 'Line' });
		this.footerEl.createSpan({ cls: 'ultra-search-legend-desc', text: ' Line Match' });

		this.footerEl.createSpan({ cls: 'ultra-search-badge badge-file', text: 'File' });
		this.footerEl.createSpan({ cls: 'ultra-search-legend-desc', text: ' File Name Match' });
	}

	getSuggestions(query: string): SearchResult[] | Promise<SearchResult[]> {
		const trimmedQuery = query.trim();
		const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(t => t.length > 0);
		this.terms = terms;

		if (trimmedQuery.length < this.plugin.settings.minQueryLength || terms.length === 0) {
			if (this.searchTimeoutId !== null) {
				window.clearTimeout(this.searchTimeoutId);
				this.searchTimeoutId = null;
			}
			if (this.activeResolve) {
				this.activeResolve([]);
				this.activeResolve = null;
			}
			this.lastQuery = '';
			this.lastResults = [];
			return [];
		}

		// Cache optimization: If query hasn't changed, return cached results immediately
		if (trimmedQuery === this.lastQuery) {
			return this.lastResults;
		}

		// Cancel existing timeout and resolve previous search promise with empty list
		if (this.searchTimeoutId !== null) {
			window.clearTimeout(this.searchTimeoutId);
			this.searchTimeoutId = null;
		}
		if (this.activeResolve) {
			this.activeResolve([]);
			this.activeResolve = null;
		}

		// Return debounced promise (200ms delay) to prevent UI block while typing
		return new Promise((resolve) => {
			this.activeResolve = resolve;
			this.searchTimeoutId = window.setTimeout(() => {
				const results = this.performSearch(terms);
				this.lastQuery = trimmedQuery;
				this.lastResults = results;
				this.activeResolve = null;
				this.searchTimeoutId = null;
				resolve(results);
			}, 200);
		});
	}

	private performSearch(terms: string[]): SearchResult[] {
		// Evaluate longer terms first to reject non-matching lines sooner,
		// while preserving original order for getInOrderBonus.
		const filterTerms = terms.length > 1
			? [...terms].sort((a, b) => b.length - a.length)
			: terms;

		const maxResults = Math.max(1, this.plugin.settings.maxResults);
		const topResults: SearchResult[] = [];

		for (const entry of this.plugin.index.values()) {
			const { file, fileNameLower, lines } = entry;

			// 1. Match File Name
			let fileMatchesAll = true;
			let fileTotalScore = 0;

			for (const term of filterTerms) {
				const match = fuzzyMatch(fileNameLower, term);
				if (!match.matches) {
					fileMatchesAll = false;
					break;
				}
				fileTotalScore += match.score;
			}

			if (fileMatchesAll) {
				fileTotalScore += getInOrderBonus(fileNameLower, terms);

				// Penalize long file names slightly to prioritize shorter ones
				fileTotalScore -= file.name.length * 0.01;

				// Give file name match a slight boost so it ranks higher than individual line matches
				fileTotalScore += 10;

				if (topResults.length < maxResults || fileTotalScore > topResults[maxResults - 1]!.score) {
					insertTopResult(topResults, {
						type: 'file',
						file,
						text: file.name,
						score: fileTotalScore
					}, maxResults);
				}
			}

			// 2. Match Lines
			for (const line of lines) {
				let matchesAll = true;
				let totalScore = 0;

				for (const term of filterTerms) {
					const match = fuzzyMatch(line.lowerText, term);
					if (!match.matches) {
						matchesAll = false;
						break;
					}
					totalScore += match.score;
				}

				if (matchesAll) {
					totalScore += getInOrderBonus(line.lowerText, terms);

					// Penalize long lines slightly to prioritize shorter ones
					totalScore -= line.text.length * 0.01;

					if (topResults.length < maxResults || totalScore > topResults[maxResults - 1]!.score) {
						insertTopResult(topResults, {
							type: 'line',
							file,
							lineNumber: line.lineNumber,
							text: line.text,
							score: totalScore
						}, maxResults);
					}
				}
			}
		}

		return topResults;
	}

	renderSuggestion(suggestion: SearchResult, el: HTMLElement) {
		el.addClass('ultra-search-suggestion');
		const contentEl = el.createDiv({ cls: 'suggestion-content' });
		const titleEl = contentEl.createDiv({ cls: 'suggestion-title' });

		// Custom partial highlighter rendering
		this.renderHighlightedText(titleEl, suggestion.text, this.terms);

		const noteEl = contentEl.createDiv({ cls: 'suggestion-note' });
		noteEl.createSpan({ cls: 'ultra-search-file', text: suggestion.file.path });

		if (suggestion.type === 'line' && suggestion.lineNumber !== undefined) {
			noteEl.createSpan({ cls: 'ultra-search-separator', text: ' : ' });
			noteEl.createSpan({ cls: 'ultra-search-linenumber', text: `Line ${suggestion.lineNumber}` });
		}

		// Create badge on the right
		const badgeClass = suggestion.type === 'line' ? 'badge-line' : 'badge-file';
		const badgeText = suggestion.type === 'line' ? 'Line' : 'File';
		el.createDiv({ cls: `ultra-search-badge ${badgeClass}`, text: badgeText });
	}

	// Custom inline partial text highlighter using batched DOM runs
	renderHighlightedText(parentEl: HTMLElement, text: string, terms: string[]) {
		const segments = getPartialHighlightSegments(text, terms);
		for (const segment of segments) {
			if (segment.highlighted) {
				parentEl.createSpan({ cls: 'suggestion-highlight', text: segment.text });
			} else {
				parentEl.appendText(segment.text);
			}
		}
	}

	// Navigate to selected file and line
	onChooseSuggestion(suggestion: SearchResult, evt: MouseEvent | KeyboardEvent): void {
		const openInNewLeaf = Keymap.isModifier(evt, 'Mod');
		const lineNumber = suggestion.type === 'line' ? suggestion.lineNumber : undefined;
		void openFileAtLine(this.app, suggestion.file, lineNumber, openInNewLeaf);
	}
}

class FolderSuggest extends AbstractInputSuggest<string> {
	private inputEl: HTMLInputElement;

	constructor(app: App, inputEl: HTMLInputElement) {
		super(app, inputEl);
		this.inputEl = inputEl;
	}

	getSuggestions(query: string): string[] {
		const cursor = this.inputEl.selectionStart ?? query.length;
		const beforeText = query.substring(0, cursor);
		const lastCommaBefore = beforeText.lastIndexOf(',');

		const afterText = query.substring(cursor);
		const nextCommaAfter = afterText.indexOf(',');
		const lastCommaAfter = nextCommaAfter === -1 ? query.length : cursor + nextCommaAfter;

		const currentSegment = query.substring(lastCommaBefore + 1, lastCommaAfter).trim().toLowerCase();

		const folders = this.app.vault.getAllLoadedFiles()
			.filter((file): file is TFolder => file instanceof TFolder && !file.isRoot())
			.map(folder => folder.path);

		return folders
			.filter(path => path.toLowerCase().includes(currentSegment))
			.sort((a, b) => a.localeCompare(b));
	}

	renderSuggestion(value: string, el: HTMLElement): void {
		el.setText(value);
	}

	selectSuggestion(value: string, _evt: MouseEvent | KeyboardEvent): void {
		const currentVal = this.inputEl.value;
		const cursor = this.inputEl.selectionStart ?? currentVal.length;

		const beforeText = currentVal.substring(0, cursor);
		const lastCommaBefore = beforeText.lastIndexOf(',');

		const afterText = currentVal.substring(cursor);
		const nextCommaAfter = afterText.indexOf(',');
		const lastCommaAfter = nextCommaAfter === -1 ? currentVal.length : cursor + nextCommaAfter;

		const beforeSegment = currentVal.substring(0, lastCommaBefore + 1);
		const afterSegment = currentVal.substring(lastCommaAfter);

		let leading = beforeSegment;
		if (leading.endsWith(',')) {
			leading += ' ';
		}

		let newVal = '';
		let cursorPosition = 0;
		if (afterSegment.trim().length === 0) {
			newVal = leading + value + ', ';
			cursorPosition = newVal.length;
		} else {
			newVal = leading + value + afterSegment;
			cursorPosition = leading.length + value.length;
		}

		this.setValue(newVal);

		this.inputEl.focus();
		this.inputEl.setSelectionRange(cursorPosition, cursorPosition);

		this.inputEl.dispatchEvent(new Event('input'));
		this.close();
	}
}

// Settings Tab UI
class UltraSearchSettingTab extends PluginSettingTab {
	plugin: UltraSearchPlugin;

	constructor(app: App, plugin: UltraSearchPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions() {
		return [];
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Minimum query length')
			.setDesc('Minimum number of characters to type before triggering search.')
			.addText(text => text
				.setPlaceholder('1')
				.setValue(String(this.plugin.settings.minQueryLength))
				.onChange((value) => {
					const num = parseInt(value, 10);
					if (!isNaN(num) && num >= 1) {
						this.plugin.settings.minQueryLength = num;
						void this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Maximum results')
			.setDesc('Maximum number of matching results to display.')
			.addText(text => text
				.setPlaceholder('10')
				.setValue(String(this.plugin.settings.maxResults))
				.onChange((value) => {
					const num = parseInt(value, 10);
					if (!isNaN(num) && num >= 1) {
						this.plugin.settings.maxResults = num;
						void this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Exclude folders')
			.setDesc('Comma-separated list of folders to exclude from search (e.g. templates, archives).')
			.addText(text => {
				text.setPlaceholder('templates, archives')
					.setValue(this.plugin.settings.excludeFolders)
					.onChange((value) => {
						this.plugin.settings.excludeFolders = value;
						void this.plugin.saveSettings();
						// Debounced index rebuild to avoid concurrent rebuild storms while typing
						this.plugin.scheduleRebuildIndex();
					});
				new FolderSuggest(this.app, text.inputEl);
			});

		new Setting(containerEl)
			.setName('Gemini API Key Secret')
			.setDesc('Select the Secret ID from your Obsidian Keychain that contains your Gemini API key.')
			.addDropdown(dropdown => {
				const secrets = this.app.secretStorage.listSecrets();
				dropdown.addOption('', 'Select a secret...');
				secrets.forEach(secretId => { dropdown.addOption(secretId, secretId); });
				dropdown.setValue(this.plugin.settings.geminiSecretId)
					.onChange((value) => {
						this.plugin.settings.geminiSecretId = value;
						void this.plugin.saveSettings();
					});
			});
	}
}
