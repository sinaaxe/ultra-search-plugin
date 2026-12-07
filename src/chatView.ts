import { ItemView, WorkspaceLeaf, Component, MarkdownRenderer, Notice, TFile, Keymap } from 'obsidian';
import type UltraSearchPlugin from './main';
import { performGeminiChat } from './gemini';
import { openFileAtLine } from './navigation';
import type { ChatReference } from './types';

export const CHAT_VIEW_TYPE = 'ultra-search-chat-view';

interface ChatMessage {
	role: 'user' | 'model';
	text: string;     // The raw text or response representation (for user, query. For model, the raw JSON string)
	answer: string;   // The clean answer markdown text
	references?: ChatReference[];
}

export class UltraSearchChatView extends ItemView {
	plugin: UltraSearchPlugin;
	history: ChatMessage[] = [];
	isGenerating = false;

	// UI Elements
	chatHistoryEl!: HTMLElement;
	inputEl!: HTMLTextAreaElement;
	sendBtnEl!: HTMLButtonElement;
	contextDropdownEl!: HTMLSelectElement;
	includeRefsCheckbox!: HTMLInputElement;
	googleSearchCheckbox!: HTMLInputElement;
	modelDropdownEl!: HTMLSelectElement;
	clearBtnEl!: HTMLButtonElement;
	renderComponents: Component[] = [];
	private welcomeEl: HTMLElement | null = null;
	private activeRequestId = 0;

	constructor(leaf: WorkspaceLeaf, plugin: UltraSearchPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return CHAT_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'UltraSearch Chat';
	}

	getIcon(): string {
		return 'message-square';
	}

	async onOpen() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('ultra-search-chat-container');

		// Create Settings / Toolbar area
		const toolbarEl = container.createDiv({ cls: 'chat-toolbar' });

		// Context Selector
		const contextWrapper = toolbarEl.createDiv({ cls: 'chat-control-item' });
		contextWrapper.createSpan({ text: 'Context: ', cls: 'chat-label' });
		this.contextDropdownEl = contextWrapper.createEl('select', { cls: 'chat-select' });
		this.contextDropdownEl.createEl('option', { value: 'file', text: 'Current File' });
		this.contextDropdownEl.createEl('option', { value: 'folder', text: 'Current Folder' });
		this.contextDropdownEl.createEl('option', { value: 'vault', text: 'Entire Vault' });

		// Include references (use <label> so clicking the text toggles the checkbox)
		const includeRefsWrapper = toolbarEl.createEl('label', { cls: 'chat-control-item chat-checkbox-wrapper' });
		this.includeRefsCheckbox = includeRefsWrapper.createEl('input', { type: 'checkbox' });
		includeRefsWrapper.createSpan({ text: 'Include Linked Pages', cls: 'chat-label' });

		// Google Search support
		const googleSearchWrapper = toolbarEl.createEl('label', { cls: 'chat-control-item chat-checkbox-wrapper' });
		this.googleSearchCheckbox = googleSearchWrapper.createEl('input', { type: 'checkbox' });
		googleSearchWrapper.createSpan({ text: 'Internet Search*', cls: 'chat-label' });

		// Model Selector
		const modelWrapper = toolbarEl.createDiv({ cls: 'chat-control-item' });
		modelWrapper.createSpan({ text: 'Model: ', cls: 'chat-label' });
		this.modelDropdownEl = modelWrapper.createEl('select', { cls: 'chat-select' });
		this.modelDropdownEl.createEl('option', { value: 'gemini-4-hydrogen', text: 'Gemini 4 Hydrogen' });
		this.modelDropdownEl.createEl('option', { value: 'gemini-4-neon', text: 'Gemini 4 Neon' });
		this.modelDropdownEl.createEl('option', { value: 'gemini-3.5-flash-lite', text: 'Gemini 3.5 Flash Lite' });
		this.modelDropdownEl.value = 'gemini-4-hydrogen';

		const paidTierNoteEl = toolbarEl.createDiv({ cls: 'chat-paid-tier-note' });
		paidTierNoteEl.createSpan({ text: '*Requires Gemini API paid tier', cls: 'chat-note-text' });

		// Clear Chat Button
		this.clearBtnEl = toolbarEl.createEl('button', { text: 'Clear Chat', cls: 'chat-clear-btn chat-button' });
		this.clearBtnEl.addEventListener('click', () => this.clearChat());

		// Create Chat History container
		this.chatHistoryEl = container.createDiv({ cls: 'chat-history' });

		// Create Input container
		const inputContainer = container.createDiv({ cls: 'chat-input-container' });
		this.inputEl = inputContainer.createEl('textarea', {
			cls: 'chat-input',
			placeholder: 'Ask Gemini about your vault...'
		});

		this.inputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				void this.sendMessage();
			}
		});

		this.sendBtnEl = inputContainer.createEl('button', { text: 'Send', cls: 'chat-send-btn chat-button mod-cta' });
		this.sendBtnEl.addEventListener('click', () => void this.sendMessage());

		// Render initial empty / help message
		this.renderInitialMessage();
	}

	async onClose() {
		this.activeRequestId++;
		this.isGenerating = false;
		this.clearRenderComponents();
	}

	clearRenderComponents() {
		this.renderComponents.forEach(c => c.unload());
		this.renderComponents = [];
	}

	clearChat() {
		this.activeRequestId++;
		this.isGenerating = false;
		if (this.sendBtnEl) {
			this.sendBtnEl.disabled = false;
		}
		this.history = [];
		this.clearRenderComponents();
		this.chatHistoryEl.empty();
		this.renderInitialMessage();
	}

	renderInitialMessage() {
		this.welcomeEl = this.chatHistoryEl.createDiv({ cls: 'chat-welcome-message' });
		this.welcomeEl.createEl('h3', { text: 'Ask Gemini Chat' });
		this.welcomeEl.createEl('p', { text: 'Ask questions using your vault, current folder, or current file as context.' });
		this.welcomeEl.createEl('p', { text: 'Choose context mode and model above.' });
	}

	async sendMessage() {
		if (this.isGenerating) return;
		const query = this.inputEl.value.trim();
		if (!query) return;

		// Remove welcome banner once chatting starts
		if (this.welcomeEl) {
			this.welcomeEl.remove();
			this.welcomeEl = null;
		}

		// Get API Key before mutating input/history
		const secretId = this.plugin.settings.geminiSecretId;
		const rawApiKey = secretId ? this.plugin.app.secretStorage.getSecret(secretId) : null;
		const apiKey = rawApiKey ? rawApiKey : null;

		if (!apiKey) {
			new Notice('Please select and set a valid Gemini API Key secret in the plugin settings.');
			this.renderMessageToUI('model', 'Error: Gemini API Key secret is not configured in settings.');
			return;
		}

		this.inputEl.value = '';
		this.isGenerating = true;
		this.sendBtnEl.disabled = true;

		// Render user bubble immediately (do not push to this.history until the turn succeeds)
		this.renderMessageToUI('user', query);

		// Snapshot prior completed turns before the current user query
		const priorContents = this.history.map(msg => ({
			role: msg.role,
			parts: [{ text: msg.text }]
		}));

		// Render lightweight placeholder bubble (not added to history or renderComponents)
		const placeholderMessageEl = this.renderPlaceholderBubble('Gathering context and thinking...');

		const requestId = ++this.activeRequestId;

		try {
			const contextMode = this.contextDropdownEl.value as 'file' | 'folder' | 'vault';
			const includeReferences = this.includeRefsCheckbox.checked;
			const enableGoogleSearch = this.googleSearchCheckbox.checked;

			const { answer, references } = await performGeminiChat(
				this.app,
				this.plugin,
				priorContents,
				query,
				contextMode,
				includeReferences,
				apiKey,
				this.modelDropdownEl.value,
				enableGoogleSearch
			);

			// Discard stale response if user cleared chat or closed the view while in flight
			if (requestId !== this.activeRequestId) {
				return;
			}

			placeholderMessageEl.remove();

			// Construct raw JSON format to store in history so model sees exact format in subsequent turns
			const rawModelResponse = JSON.stringify({
				answer,
				references: references.map(ref => ({
					path: ref.path,
					line: ref.lineNumber
				}))
			});

			// Commit the completed turn pair to conversation history
			this.history.push({ role: 'user', text: query, answer: query });
			this.history.push({ role: 'model', text: rawModelResponse, answer, references });

			this.renderMessageToUI('model', answer, references);
		} catch (error) {
			console.error(error);
			if (requestId !== this.activeRequestId) {
				return;
			}
			placeholderMessageEl.remove();
			const errMsg = error instanceof Error ? error.message : String(error);
			// Display error in UI without polluting conversation history
			this.renderMessageToUI('model', `Error: ${errMsg}`);
		} finally {
			if (requestId === this.activeRequestId) {
				this.isGenerating = false;
				this.sendBtnEl.disabled = false;
			}
		}
	}

	private renderPlaceholderBubble(text: string): HTMLElement {
		const messageEl = this.chatHistoryEl.createDiv({
			cls: 'chat-message chat-message-model chat-thinking'
		});
		const avatarEl = messageEl.createDiv({ cls: 'chat-avatar' });
		avatarEl.setText('AI');
		const contentContainer = messageEl.createDiv({ cls: 'chat-message-content' });
		contentContainer.setText(text);
		this.chatHistoryEl.scrollTop = this.chatHistoryEl.scrollHeight;
		return messageEl;
	}

	private renderMessageToUI(role: 'user' | 'model', displayText: string, references?: ChatReference[]): HTMLElement {
		const messageEl = this.chatHistoryEl.createDiv({
			cls: `chat-message ${role === 'user' ? 'chat-message-user' : 'chat-message-model'}`
		});

		const avatarEl = messageEl.createDiv({ cls: 'chat-avatar' });
		avatarEl.setText(role === 'user' ? 'U' : 'AI');

		const contentContainer = messageEl.createDiv({ cls: 'chat-message-content' });

		if (role === 'user') {
			contentContainer.setText(displayText);
		} else {
			// Render markdown for bot response
			const comp = new Component();
			comp.load();
			this.renderComponents.push(comp);

			void MarkdownRenderer.render(this.app, displayText, contentContainer, '', comp);

			// If there are references, render them as clickable badges
			if (references && references.length > 0) {
				const refsContainer = contentContainer.createDiv({ cls: 'chat-references-container' });
				refsContainer.createDiv({ text: 'Sources:', cls: 'chat-references-title' });
				const badgesWrapper = refsContainer.createDiv({ cls: 'chat-references-badges' });

				references.forEach(ref => {
					const badgeClass = ref.type === 'line' ? 'badge-line' : 'badge-file';
					const badgeEl = badgesWrapper.createDiv({
						cls: `ultra-search-badge ${badgeClass} chat-ref-badge`,
					});

					const fileLabel = ref.lineNumber !== undefined ? `${ref.title}:${ref.lineNumber}` : ref.title;
					badgeEl.setText(fileLabel);

					badgeEl.addEventListener('click', (e) => {
						void this.navigateToResult(ref, e);
					});
				});
			}
		}

		// Scroll to bottom
		this.chatHistoryEl.scrollTop = this.chatHistoryEl.scrollHeight;

		return messageEl;
	}

	async navigateToResult(result: ChatReference, evt: MouseEvent) {
		const abstractFile = this.app.vault.getAbstractFileByPath(result.path);
		if (abstractFile instanceof TFile) {
			const openInNewLeaf = Keymap.isModifier(evt, 'Mod');
			const lineNumber = result.type === 'line' ? result.lineNumber : undefined;
			await openFileAtLine(this.app, abstractFile, lineNumber, openInNewLeaf);
		}
	}
}
