// Copyright (c) 2026 MoAccelerator

const pluginMetadata = {
	name: "qwqnt-level-guard",
	qwqnt: { name: "QQ 好友等级过滤" }
};

type RendererConfig = Pick<
	FriendLevelGuardConfig,
	"enabled" | "implementation" | "handleFilteredRequests" | "autoBlock" | "autoReply" | "minimumLevel" | "rejectMessage" | "debug"
>;

const defaultConfig: RendererConfig = {
	enabled: false,
	implementation: "native",
	handleFilteredRequests: true,
	autoBlock: true,
	autoReply: true,
	minimumLevel: 32,
	rejectMessage: "你的 QQ 等级未达到好友申请要求。",
	debug: false
};

let config: RendererConfig = { ...defaultConfig };
let lastSavedMessage = defaultConfig.rejectMessage;
let lastSavedLevel = defaultConfig.minimumLevel;
let activeContainer: HTMLElement | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveQueue = Promise.resolve();
let pendingPatch: Partial<FriendLevelGuardConfig> = {};
let localSaveCount = 0;
let configListenerReady = false;
let escapeListenerReady = false;
let settingsMountInFlight = false;

function waitForSettingsApi(): void {
	if (!globalThis.RendererEvents || !globalThis.PluginSettings || !window.friendLevelGuard) {
		setTimeout(waitForSettingsApi, 100);
		return;
	}
	RendererEvents.onSettingsWindowCreated(() => void registerSettingsPage());
	if (!configListenerReady) {
		configListenerReady = true;
		window.friendLevelGuard.onConfigChanged((nextConfig) => {
			if (localSaveCount > 0 || saveTimer !== undefined || Object.keys(pendingPatch).length > 0) {
				return;
			}
			config = { ...defaultConfig, ...nextConfig };
			lastSavedMessage = config.rejectMessage;
			lastSavedLevel = config.minimumLevel;
			if (activeContainer && activeContainer.isConnected) {
				if (!hasFocusedEditor(activeContainer)) {
					syncControls(activeContainer);
					setSaveStatus(activeContainer, "配置已热重载", "success");
				}
				void refreshRuntimeStatus(activeContainer);
			}
		});
	}
	if (!escapeListenerReady) {
		escapeListenerReady = true;
		document.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || !activeContainer || !activeContainer.isConnected) return;
			const modal = activeContainer.querySelector("#historyModal");
			if (modal?.classList.contains("is-open")) {
				closeHistory(activeContainer);
			}
		});
	}
	if (document.querySelector(".setting-tab") || location.hash.startsWith("#/setting")) {
		void registerSettingsPage();
	}
}

waitForSettingsApi();

async function registerSettingsPage(): Promise<void> {
	if (settingsMountInFlight || (activeContainer && activeContainer.isConnected)) return;
	settingsMountInFlight = true;
	try {
		const container = await PluginSettings.renderer.registerPluginSettings(pluginMetadata);
		activeContainer = container;
		config = { ...defaultConfig, ...await window.friendLevelGuard.getConfig() };
		lastSavedMessage = config.rejectMessage;
		lastSavedLevel = config.minimumLevel;
		renderSettings(container);
		void refreshHistoryCount(container);
		void refreshRuntimeStatus(container);
	} catch (error) {
		console.error("[QQ Friend Level Guard] 设置页注册失败", error);
	} finally {
		settingsMountInFlight = false;
	}
}

function hasFocusedEditor(container: HTMLElement): boolean {
	const active = document.activeElement;
	return Boolean(
		active
		&& container.contains(active)
		&& (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement)
	);
}

function renderSettings(container: HTMLElement): void {
	container.replaceChildren();
	const documentRoot = new DOMParser().parseFromString(`
		<plugin-menu>
			<setting-item class="guard-settings">
				<section class="guard-hero">
					<div class="guard-hero__icon" aria-hidden="true">盾</div>
					<div class="guard-hero__copy">
						<div class="guard-eyebrow">FRIEND REQUEST GUARD</div>
						<h1>QQ 好友等级过滤</h1>
						<p>核对申请人的 QQ 等级，并按你的规则回复、拒绝及加入黑名单。</p>
					</div>
					<div class="guard-hero__badges">
						<div id="guardState" class="guard-state"></div>
						<div id="backendState" class="guard-backend-state">检测后端状态…</div>
					</div>
				</section>

				<setting-section data-title="基础设置">
					<div class="guard-card">
						${switchRow("enabledSwitch", "启用好友等级过滤", "关闭后保留配置，但不处理新的好友申请。")}
						<div class="guard-divider"></div>
						<div class="guard-field-row">
							<div class="guard-row__copy"><h2>底层实现</h2><p>Native 被动监听好友申请；IPC 可作为兼容回退。</p></div>
							<select id="implementation" class="guard-select"><option value="native">Native（推荐）</option><option value="ipc">QwQNT IPC</option></select>
						</div>
						<div class="guard-divider"></div>
						${switchRow("handleFilteredSwitch", "一并处理被过滤申请", "也检查 QQ 风控归入“被过滤消息”的新申请。")}
						<div class="guard-divider"></div>
						${switchRow("autoBlockSwitch", "自动加入 QQ 黑名单", "拒绝低等级申请后自动拉黑；关闭时只拒绝。")}
						<div class="guard-divider"></div>
						${switchRow("debugSwitch", "启用调试日志", "将详细 Native/IPC 诊断信息写入 guard.log，便于排查问题。")}
					</div>
				</setting-section>

				<setting-section data-title="过滤规则">
					<div class="guard-card">
						<div class="guard-field-row guard-level-row">
							<div class="guard-row__copy"><h2>自动屏蔽等级</h2><p id="levelHint"></p></div>
							<label class="guard-number-wrap"><input id="minimumLevel" class="guard-number" type="number" min="0" max="320" step="1" inputmode="numeric"/><span>级</span></label>
						</div>
						<div class="guard-rank-preview"><div id="levelIcons" class="qq-rank-icons"></div><span id="levelText"></span></div>
					</div>
				</setting-section>

				<setting-section data-title="自动回复">
					<div class="guard-card">
						${switchRow("autoReplySwitch", "发送临时回复", "关闭后直接拒绝申请，不再建立好友验证临时会话。")}
						<div class="guard-divider"></div>
						<div id="messageEditor" class="guard-message-card">
							<div class="guard-message-heading"><div class="guard-row__copy"><h2>回复内容</h2><p>输入时自动保存；可拖动文本框右下角调整高度。</p></div><span id="messageCount" class="guard-count" aria-live="polite">0 字 · 0 行</span></div>
							<textarea id="rejectMessage" class="guard-textarea" rows="3" spellcheck="false" placeholder="输入发送给低等级申请人的回复……"></textarea>
							<div class="guard-shortcuts"><span>支持复制、粘贴、剪切、撤销及重做</span><span>Ctrl+S 立即保存</span></div>
						</div>
					</div>
				</setting-section>

				<setting-section data-title="处理记录">
					<div class="guard-card">
						<div class="guard-history-entry">
							<div class="guard-history-entry__icon">记</div>
							<div class="guard-row__copy"><h2>已处理的好友申请</h2><p>查看申请人资料、等级、处理时间和临时回复状态。</p></div>
							<button id="openHistory" class="guard-primary-button" type="button">查看记录 <span id="historyCount" class="guard-button-count">0</span></button>
						</div>
					</div>
				</setting-section>

				<div class="guard-footer">
					<div id="saveStatus" class="guard-save-status"><span class="guard-save-dot"></span><span class="guard-save-text">配置已载入</span></div>
					<button id="reloadConfig" class="guard-secondary-button" type="button">从磁盘重载</button>
				</div>

				<div id="historyModal" class="guard-modal" aria-hidden="true">
					<div class="guard-modal__backdrop" data-close-history></div>
					<section class="guard-history-window" role="dialog" aria-modal="true" aria-labelledby="historyTitle" tabindex="-1">
						<header class="guard-history-header">
							<div><div class="guard-eyebrow">PROCESSING HISTORY</div><h2 id="historyTitle">已处理申请</h2><p>按处理时间从新到旧排列</p></div>
							<div class="guard-history-actions"><button id="refreshHistory" class="guard-secondary-button" type="button">刷新</button><button class="guard-icon-button" data-close-history type="button" aria-label="关闭">×</button></div>
						</header>
						<div id="historyList" class="guard-history-list"></div>
					</section>
				</div>

				<style>${styles()}</style>
			</setting-item>
		</plugin-menu>
	`, "text/html").querySelector("plugin-menu");
	if (!documentRoot) return;
	container.append(documentRoot);
	bindControls(container);
	syncControls(container);
}

function switchRow(id: string, title: string, description: string): string {
	return `<div class="guard-row"><div class="guard-row__copy"><h2>${title}</h2><p>${description}</p></div><button id="${id}" class="q-switch guard-switch" type="button" role="switch" aria-label="${title}"><span class="q-switch__handle"></span></button></div>`;
}

function bindControls(container: HTMLElement): void {
	bindSwitch(container, "enabledSwitch", "enabled");
	bindSwitch(container, "handleFilteredSwitch", "handleFilteredRequests");
	bindSwitch(container, "autoBlockSwitch", "autoBlock");
	bindSwitch(container, "autoReplySwitch", "autoReply");
	bindSwitch(container, "debugSwitch", "debug");

	const implementation = container.querySelector<HTMLSelectElement>("#implementation");
	const level = container.querySelector<HTMLInputElement>("#minimumLevel");
	const message = container.querySelector<HTMLTextAreaElement>("#rejectMessage");

	implementation?.addEventListener("change", () => {
		const nextImpl = implementation.value === "ipc" ? "ipc" : "native";
		config.implementation = nextImpl;
		void saveNow(container, { implementation: nextImpl });
	});

	level?.addEventListener("input", () => {
		const trimmed = level.value.trim();
		if (!trimmed) return;
		const next = clampLevel(trimmed);
		config.minimumLevel = next;
		renderLevel(container);
		scheduleSave(container, { minimumLevel: next });
	});

	const commitLevel = (): void => {
		if (!level) return;
		const trimmed = level.value.trim();
		if (!trimmed) {
			level.value = String(config.minimumLevel);
			renderLevel(container);
			return;
		}
		const next = clampLevel(trimmed);
		level.value = String(next);
		config.minimumLevel = next;
		renderLevel(container);
		if (saveTimer !== undefined || pendingPatch.minimumLevel !== undefined || next !== lastSavedLevel) {
			void saveNow(container, { minimumLevel: next });
		}
	};
	level?.addEventListener("change", commitLevel);
	level?.addEventListener("blur", () => {
		if (!level) return;
		if (!level.value.trim()) {
			level.value = String(config.minimumLevel);
			renderLevel(container);
		}
	});

	message?.addEventListener("input", () => {
		config.rejectMessage = message.value;
		renderMessageCount(container, message.value);
		scheduleSave(container, { rejectMessage: message.value });
	});
	message?.addEventListener("blur", () => {
		if (saveTimer !== undefined || message.value !== lastSavedMessage) {
			void saveNow(container, { rejectMessage: message.value });
		}
	});

	container.addEventListener("keydown", (event) => {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
			event.preventDefault();
			const patch: Partial<FriendLevelGuardConfig> = {};
			if (message) patch.rejectMessage = message.value;
			if (level && level.value.trim()) {
				const next = clampLevel(level.value.trim());
				level.value = String(next);
				config.minimumLevel = next;
				renderLevel(container);
				patch.minimumLevel = next;
			}
			void saveNow(container, patch);
		}
	});

	container.querySelector("#reloadConfig")?.addEventListener("click", async () => {
		if (saveTimer !== undefined) {
			clearTimeout(saveTimer);
			saveTimer = undefined;
		}
		pendingPatch = {};
		try {
			config = { ...defaultConfig, ...await window.friendLevelGuard.reloadConfig() };
			lastSavedMessage = config.rejectMessage;
			lastSavedLevel = config.minimumLevel;
			syncControls(container);
			setSaveStatus(container, "已从磁盘重载", "success");
			void refreshRuntimeStatus(container);
		} catch (error) {
			setSaveStatus(container, `重载失败：${errorMessage(error)}`, "error");
		}
	});

	container.querySelector("#openHistory")?.addEventListener("click", () => void openHistory(container));
	container.querySelector("#refreshHistory")?.addEventListener("click", () => void loadHistory(container));
	container.querySelectorAll("[data-close-history]").forEach((button) => button.addEventListener("click", () => closeHistory(container)));
}

type BooleanConfigKey = "enabled" | "handleFilteredRequests" | "autoBlock" | "autoReply" | "debug";

function bindSwitch(container: HTMLElement, id: string, key: BooleanConfigKey): void {
	const button = container.querySelector<HTMLButtonElement>(`#${id}`);
	button?.addEventListener("click", () => {
		config[key] = !config[key];
		setSwitch(button, config[key]);
		if (key === "enabled") renderGuardState(container);
		if (key === "autoReply") renderReplyState(container);
		void saveNow(container, { [key]: config[key] });
	});
}

function syncControls(container: HTMLElement): void {
	setSwitch(container.querySelector("#enabledSwitch"), config.enabled);
	setSwitch(container.querySelector("#handleFilteredSwitch"), config.handleFilteredRequests);
	setSwitch(container.querySelector("#autoBlockSwitch"), config.autoBlock);
	setSwitch(container.querySelector("#autoReplySwitch"), config.autoReply);
	setSwitch(container.querySelector("#debugSwitch"), config.debug);
	const implementation = container.querySelector<HTMLSelectElement>("#implementation");
	const level = container.querySelector<HTMLInputElement>("#minimumLevel");
	const message = container.querySelector<HTMLTextAreaElement>("#rejectMessage");
	if (implementation) implementation.value = config.implementation;
	if (level) level.value = String(config.minimumLevel);
	if (message) message.value = config.rejectMessage;
	renderGuardState(container);
	renderLevel(container);
	renderMessageCount(container, message?.value ?? config.rejectMessage);
	renderReplyState(container);
}

function setSwitch(button: Element | null, enabled: boolean): void {
	if (!button) return;
	button.classList.toggle("is-active", Boolean(enabled));
	button.setAttribute("aria-checked", String(Boolean(enabled)));
}

function renderGuardState(container: HTMLElement): void {
	const state = container.querySelector("#guardState");
	if (!state) return;
	state.textContent = config.enabled ? "过滤已启用" : "过滤已暂停";
	state.classList.toggle("is-on", config.enabled);
	state.classList.toggle("is-off", !config.enabled);
}

async function refreshRuntimeStatus(container: HTMLElement): Promise<void> {
	const badge = container.querySelector<HTMLElement>("#backendState");
	if (!badge || typeof window.friendLevelGuard?.getStatus !== "function") return;
	try {
		const status = await window.friendLevelGuard.getStatus();
		badge.classList.remove("is-ready", "is-warn");
		if (status.implementation === "native") {
			if (status.nativeListenerAttached) {
				badge.textContent = "Native 已就绪";
				badge.classList.add("is-ready");
				badge.title = status.source ? `已连接：${status.source}` : "Native 后端已就绪";
			} else if (status.ipcListenerAttached) {
				badge.textContent = "Native 等待中 · IPC 兜底";
				badge.classList.add("is-warn");
				badge.title = status.lastError || "等待 Native Wrapper 会话初始化";
			} else {
				badge.textContent = "Native 初始化中";
				badge.classList.add("is-warn");
				badge.title = status.lastError || "等待 QQ 内核服务就绪";
			}
			return;
		}
		if (status.ipcListenerAttached) {
			badge.textContent = "IPC 兼容模式已就绪";
			badge.classList.add("is-ready");
			badge.title = `可用 QQ 窗口：${status.activeWindowCount}`;
		} else {
			badge.textContent = "IPC 等待拦截器";
			badge.classList.add("is-warn");
			badge.title = "等待 qwqnt-ipc-interceptor 就绪";
		}
	} catch {
		badge.textContent = "状态读取失败";
		badge.classList.add("is-warn");
	}
}

function renderReplyState(container: HTMLElement): void {
	const editor = container.querySelector("#messageEditor");
	editor?.classList.toggle("is-disabled", !config.autoReply);
	editor?.setAttribute("data-reply-state", config.autoReply ? "enabled" : "disabled");
}

function clampLevel(value: unknown): number {
	const trimmed = typeof value === "string" ? value.trim() : value;
	if (trimmed === "" || trimmed === null || trimmed === undefined) return config.minimumLevel;
	const number = Number(trimmed);
	return Number.isFinite(number) ? Math.max(0, Math.min(320, Math.floor(number))) : config.minimumLevel;
}

function rankHtml(level: number): string {
	let remaining = clampLevel(level);
	const parts: Array<readonly [number, "penguin" | "crown" | "sun" | "moon" | "star", string]> = [
		[256, "penguin", "企鹅"],
		[64, "crown", "皇冠"],
		[16, "sun", "太阳"],
		[4, "moon", "月亮"],
		[1, "star", "星星"]
	];
	const output: string[] = [];
	for (const [value, type, label] of parts) {
		const count = Math.floor(remaining / value);
		remaining %= value;
		for (let index = 0; index < count; index += 1) {
			output.push(`<span class="qq-rank-icon qq-rank-icon--${type}" title="${label}">${rankIconSvg(type)}</span>`);
		}
	}
	return output.length ? output.join("") : `<span class="qq-rank-zero">0 级</span>`;
}

function rankIconSvg(type: "penguin" | "crown" | "sun" | "moon" | "star"): string {
	if (type === "penguin") return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5c-4.2 0-6.8 3.2-6.8 7.5 0 2.6-.9 4.5-1.5 5.9-.3.7.2 1.5 1 1.5h1.8c.5 1.8 2.6 3.6 5.5 3.6s5-1.8 5.5-3.6h1.8c.8 0 1.3-.8 1-1.5-.6-1.4-1.5-3.3-1.5-5.9 0-4.3-2.6-7.5-6.8-7.5Z"/><ellipse class="rank-detail" cx="12" cy="14.2" rx="3.4" ry="4.1"/></svg>`;
	if (type === "crown") return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.2 7.5 11 12 4l4.5 7L21 7.2 19.1 19H4.9L3 7.2Z"/><path class="rank-detail" d="M5.3 16.2h13.4"/></svg>`;
	if (type === "sun") return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5"/><path class="rank-detail" d="M12 1.8v3M12 19.2v3M1.8 12h3M19.2 12h3M4.8 4.8l2.1 2.1M17.1 17.1l2.1 2.1M19.2 4.8l-2.1 2.1M6.9 17.1l-2.1 2.1"/></svg>`;
	if (type === "moon") return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.9 16.8A8.2 8.2 0 0 1 8.1 6a8 8 0 1 0 9.8 10.8Z"/></svg>`;
	return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.4 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5-4.7-4.6 6.5-.9L12 2.4Z"/></svg>`;
}

function renderLevel(container: HTMLElement): void {
	const hint = container.querySelector("#levelHint");
	const icons = container.querySelector("#levelIcons");
	const text = container.querySelector("#levelText");
	if (hint) hint.textContent = `低于 ${config.minimumLevel} 级的申请会触发自动处理。`;
	if (icons) icons.innerHTML = rankHtml(config.minimumLevel);
	if (text) text.textContent = `${config.minimumLevel} 级`;
}

function renderMessageCount(container: HTMLElement, currentValue: string): void {
	const count = container.querySelector("#messageCount");
	if (!count) return;
	const value = String(currentValue ?? "");
	const characterCount = Array.from(value).length;
	const lineCount = value.length ? value.split(/\r\n|\r|\n/).length : 0;
	count.textContent = `${characterCount} 字 · ${lineCount} 行`;
	count.classList.toggle("is-empty", characterCount === 0);
}

function scheduleSave(container: HTMLElement, patch: Partial<FriendLevelGuardConfig>): void {
	pendingPatch = { ...pendingPatch, ...patch };
	if (saveTimer !== undefined) clearTimeout(saveTimer);
	setSaveStatus(container, "等待自动保存…", "saving");
	saveTimer = setTimeout(() => {
		saveTimer = undefined;
		const queued = pendingPatch;
		pendingPatch = {};
		void persistConfig(container, queued);
	}, 450);
}

async function saveNow(container: HTMLElement, patch: Partial<FriendLevelGuardConfig>): Promise<void> {
	if (saveTimer !== undefined) {
		clearTimeout(saveTimer);
		saveTimer = undefined;
	}
	const queued = { ...pendingPatch, ...patch };
	pendingPatch = {};
	await persistConfig(container, queued);
}

async function persistConfig(container: HTMLElement, patch: Partial<FriendLevelGuardConfig>): Promise<void> {
	setSaveStatus(container, "正在保存…", "saving");
	localSaveCount += 1;
	saveQueue = saveQueue.then(async () => {
		try {
			const saved = await window.friendLevelGuard.saveConfig(patch);
			config = { ...defaultConfig, ...saved };
			lastSavedMessage = config.rejectMessage;
			lastSavedLevel = config.minimumLevel;
			setSaveStatus(container, `已自动保存 · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, "success");
			void refreshRuntimeStatus(container);
		} catch (error) {
			setSaveStatus(container, `保存失败：${errorMessage(error)}`, "error");
		} finally {
			localSaveCount = Math.max(0, localSaveCount - 1);
		}
	});
	await saveQueue;
}

function setSaveStatus(container: HTMLElement, message: string, state: "saving" | "success" | "error"): void {
	const status = container.querySelector("#saveStatus");
	const text = status?.querySelector(".guard-save-text");
	if (!status || !text) return;
	status.classList.remove("is-saving", "is-success", "is-error");
	status.classList.add(`is-${state}`);
	text.textContent = message;
}

async function refreshHistoryCount(container: HTMLElement): Promise<void> {
	try {
		const records = await window.friendLevelGuard.getHistory();
		const count = container.querySelector("#historyCount");
		if (count) count.textContent = String(Array.isArray(records) ? records.length : 0);
	} catch {
		// 主功能不受计数读取失败影响。
	}
}

async function openHistory(container: HTMLElement): Promise<void> {
	const modal = container.querySelector<HTMLElement>("#historyModal");
	if (!modal) return;
	modal.classList.add("is-open");
	modal.setAttribute("aria-hidden", "false");
	modal.querySelector<HTMLElement>(".guard-icon-button[data-close-history]")?.focus();
	await loadHistory(container);
}

function closeHistory(container: HTMLElement): void {
	const modal = container.querySelector("#historyModal");
	modal?.classList.remove("is-open");
	modal?.setAttribute("aria-hidden", "true");
}

async function loadHistory(container: HTMLElement): Promise<void> {
	const list = container.querySelector("#historyList");
	if (!list) return;
	list.innerHTML = `<div class="guard-history-loading"><span></span>正在读取处理记录…</div>`;
	try {
		const records = await window.friendLevelGuard.getHistory();
		const safeRecords = Array.isArray(records) ? records : [];
		const count = container.querySelector("#historyCount");
		if (count) count.textContent = String(safeRecords.length);
		list.innerHTML = safeRecords.length
			? safeRecords.map(historyCardHtml).join("")
			: `<div class="guard-history-empty"><div>暂无记录</div><p>完成一次低等级申请处理后，详细信息会显示在这里。</p></div>`;
		list.querySelectorAll("img").forEach((image) => {
			if (image.complete && image.naturalWidth === 0) {
				image.classList.add("is-error");
			} else {
				image.addEventListener("error", () => image.classList.add("is-error"), { once: true });
			}
		});
	} catch (error) {
		list.innerHTML = `<div class="guard-history-empty"><div>读取失败</div><p>${escapeHtml(errorMessage(error))}</p></div>`;
	}
}

function historyCardHtml(record: FriendLevelGuardHistoryRecord): string {
	const qq = String(record.qq || "未知 QQ");
	const nickname = String(record.nickname || "未获取昵称");
	const level = typeof record.level === "number" && Number.isFinite(record.level) ? record.level : null;
	const safeAvatarUrl = /^https?:\/\//i.test(String(record.avatarUrl ?? "")) ? String(record.avatarUrl) : "";
	const avatar = safeAvatarUrl ? `<img src="${escapeAttribute(safeAvatarUrl)}" alt="" referrerpolicy="no-referrer"/>` : "";
	const avatarInitial = Array.from(nickname)[0] || "?";
	const reply = replyStatus(record.replyStatus);
	const blockBadge = record.blockStatus === "success"
		? `<span class="guard-source guard-source--blocked">已拉黑</span>`
		: `<span class="guard-source">仅拒绝</span>`;
	return `<article class="guard-history-card">
		<div class="guard-history-person">
			<div class="guard-avatar">${avatar}<span>${escapeHtml(avatarInitial)}</span></div>
			<div class="guard-person-copy"><div class="guard-person-name">${escapeHtml(nickname)} <span class="guard-source">${record.source === "filtered" ? "被过滤申请" : "普通申请"}</span>${blockBadge}</div><div class="guard-person-qq">QQ ${escapeHtml(qq)}</div></div>
			<div class="guard-history-rank"><div class="qq-rank-icons">${level === null ? `<span class="qq-rank-zero">等级未知</span>` : rankHtml(level)}</div><strong>${level === null ? "—" : `${level} 级`}</strong></div>
		</div>
		<div class="guard-history-meta"><div><span>申请时间</span><strong>${formatTime(record.requestTime)}</strong></div><div><span>处理时间</span><strong>${formatTime(record.handledTime)}</strong></div></div>
		<div class="guard-reply-record"><div class="guard-reply-heading"><span>临时回复</span><span class="guard-status guard-status--${reply.type}">${reply.label}</span></div><p>${record.replyMessage ? escapeHtml(record.replyMessage) : "未发送临时消息"}</p></div>
	</article>`;
}

function replyStatus(status: FriendLevelGuardHistoryRecord["replyStatus"]): { type: string; label: string } {
	if (status === "success") return { type: "success", label: "发送成功" };
	if (status === "failed") return { type: "failed", label: "发送失败" };
	if (status === "disabled") return { type: "muted", label: "自动回复已关闭" };
	return { type: "muted", label: "内容为空" };
}

function formatTime(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? escapeHtml(String(value || "未知")) : date.toLocaleString("zh-CN", { hour12: false });
}

function escapeHtml(value: string): string {
	const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
	return String(value).replace(/[&<>"']/g, (character) => entities[character] ?? character);
}

function escapeAttribute(value: string): string {
	return escapeHtml(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function styles(): string {
	return `
	.guard-settings{--accent:#5b8cff;--accent2:#8a68ff;display:block;margin:20px;color:var(--text_primary)}
	.guard-hero{position:relative;display:flex;align-items:center;gap:18px;overflow:hidden;margin-bottom:22px;padding:22px 24px;border:1px solid color-mix(in srgb,var(--accent) 24%,transparent);border-radius:18px;background:radial-gradient(circle at 88% 20%,color-mix(in srgb,var(--accent2) 24%,transparent),transparent 36%),linear-gradient(135deg,color-mix(in srgb,var(--accent) 14%,var(--background-color-05)),var(--background-color-05));box-shadow:0 12px 32px rgba(26,53,110,.10)}
	.guard-hero__icon{display:grid;flex:0 0 58px;width:58px;height:64px;place-items:center;color:#fff;font-size:24px;font-weight:750;background:linear-gradient(145deg,var(--accent),var(--accent2));clip-path:polygon(50% 0,93% 14%,86% 72%,50% 100%,14% 72%,7% 14%);filter:drop-shadow(0 8px 12px rgba(65,86,190,.25))}
	.guard-hero__copy,.guard-row__copy{min-width:0;flex:1}.guard-eyebrow{margin-bottom:3px;color:var(--accent);font-size:10px;font-weight:750;letter-spacing:.13em}.guard-hero h1{margin:0;font-size:22px}.guard-hero p,.guard-row__copy p{margin:5px 0 0;color:var(--text_secondary);font-size:min(var(--font_size_2),14px);line-height:1.55}.guard-row__copy h2{margin:0;font-size:min(var(--font_size_3),16px);font-weight:600}
	.guard-hero__badges{z-index:1;display:flex;flex:0 0 auto;flex-direction:column;align-items:flex-end;gap:6px}
	.guard-state{padding:6px 11px;border-radius:999px;font-size:12px;font-weight:650}.guard-state.is-on{color:#2fd184;background:rgba(47,209,132,.16)}.guard-state.is-off{color:var(--text_tertiary);background:rgba(127,127,127,.14)}
	.guard-backend-state{padding:4px 9px;border-radius:999px;font-size:11px;font-weight:550;color:var(--text_secondary);background:rgba(127,127,127,.12)}.guard-backend-state.is-ready{color:#6aa8ff;background:rgba(91,140,255,.15)}.guard-backend-state.is-warn{color:#e6a23c;background:rgba(230,162,60,.16)}
	.guard-card{overflow:hidden;margin-bottom:20px;border:1px solid rgba(127,127,127,.13);border-radius:14px;background:color-mix(in srgb,var(--background-color-05) 90%,transparent)}.guard-row,.guard-field-row,.guard-history-entry{display:flex;align-items:center;justify-content:space-between;gap:22px;padding:17px 19px}.guard-divider{height:1px;margin:0 19px;background:rgba(127,127,127,.13)}.guard-switch{flex:0 0 auto;cursor:pointer;border:0}.guard-select,.guard-number-wrap{border:1px solid rgba(127,127,127,.24);border-radius:10px;outline:0;color:var(--text_primary);background:var(--background-color-01);font:inherit}.guard-select{min-width:148px;padding:8px 34px 8px 11px}.guard-number-wrap{display:flex;align-items:center;gap:7px;padding:5px 10px;color:var(--text_secondary)}.guard-number{width:66px;border:0;outline:0;color:var(--text_primary);background:transparent;font:inherit;font-size:18px;font-weight:650;text-align:right}
	.guard-rank-preview{display:flex;align-items:center;gap:12px;margin:0 19px 17px;padding:13px 15px;border-radius:12px;background:linear-gradient(90deg,rgba(255,190,54,.09),rgba(91,140,255,.06));color:var(--text_secondary);font-size:12px}.qq-rank-icons{display:flex;align-items:center;gap:3px;min-width:0;flex-wrap:wrap}.qq-rank-icon{display:inline-grid;width:22px;height:22px;place-items:center;filter:drop-shadow(0 2px 2px rgba(0,0,0,.12))}.qq-rank-icon svg{display:block;width:100%;height:100%;overflow:visible;fill:currentColor}.qq-rank-icon .rank-detail{fill:none;stroke:#fff9;stroke-width:1.3;stroke-linecap:round}.qq-rank-icon--penguin{width:24px;color:#38bdf8}.qq-rank-icon--crown{width:24px;color:#ffb326}.qq-rank-icon--sun{color:#ff7b22}.qq-rank-icon--sun .rank-detail{stroke:currentColor;stroke-width:1.7}.qq-rank-icon--moon{color:#64a9ff}.qq-rank-icon--star{width:20px;color:#58a7ff}.qq-rank-zero{color:var(--text_tertiary);font-size:12px}
	.guard-message-card{position:relative;padding:18px 19px 14px;transition:opacity .2s}.guard-message-card.is-disabled{opacity:.76}.guard-message-card.is-disabled::after{content:"当前仅保存内容，不会自动发送";display:block;margin-top:9px;color:var(--text_tertiary);font-size:10px}.guard-message-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:13px}.guard-count{flex:0 0 auto;min-width:78px;padding:5px 9px;border:1px solid color-mix(in srgb,var(--accent) 18%,transparent);border-radius:8px;color:var(--accent);background:color-mix(in srgb,var(--accent) 9%,transparent);font-size:11px;font-variant-numeric:tabular-nums;text-align:center}.guard-count.is-empty{color:var(--text_tertiary);border-color:rgba(127,127,127,.14);background:rgba(127,127,127,.08)}.guard-textarea{box-sizing:border-box;display:block;width:100%;height:auto;min-height:120px;max-height:70vh;field-sizing:content;resize:vertical;overflow-y:auto;padding:13px 14px;border:1px solid rgba(127,127,127,.24);border-radius:12px;outline:0;color:var(--text_primary);background:var(--background-color-01);font:inherit;font-size:14px;line-height:1.65;white-space:pre-wrap;word-break:break-word}.guard-textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 16%,transparent)}.guard-textarea::-webkit-resizer{background:linear-gradient(135deg,transparent 48%,color-mix(in srgb,var(--accent) 55%,transparent) 49% 58%,transparent 59% 68%,color-mix(in srgb,var(--accent) 75%,transparent) 69% 78%,transparent 79%)}.guard-shortcuts{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px 16px;margin-top:9px;color:var(--text_tertiary);font-size:10px}
	.guard-history-entry__icon{display:grid;width:42px;height:42px;place-items:center;border-radius:12px;color:#fff;background:linear-gradient(145deg,#4e91ff,#7664ef);font-weight:700}.guard-primary-button,.guard-secondary-button,.guard-icon-button{border:0;font:inherit;cursor:pointer}.guard-primary-button{padding:9px 13px;border-radius:10px;color:#fff;background:linear-gradient(135deg,var(--accent),var(--accent2));font-size:13px;font-weight:600}.guard-button-count{display:inline-grid;min-width:18px;height:18px;margin-left:4px;padding:0 4px;place-items:center;border-radius:9px;background:rgba(255,255,255,.2);font-size:10px}.guard-secondary-button{padding:8px 12px;border:1px solid rgba(127,127,127,.2);border-radius:9px;color:var(--text_primary);background:var(--background-color-01)}
	.guard-footer{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:17px 4px 4px}.guard-save-status{display:flex;align-items:center;gap:8px;color:var(--text_tertiary);font-size:12px}.guard-save-dot{width:7px;height:7px;border-radius:50%;background:#9298a6}.guard-save-status.is-saving .guard-save-dot{background:#e5a63b}.guard-save-status.is-success .guard-save-dot{background:#32be78}.guard-save-status.is-error .guard-save-dot{background:#ef5c68}
	.guard-modal{position:fixed;inset:0;z-index:10000;display:none;align-items:center;justify-content:center;padding:28px}.guard-modal.is-open{display:flex}.guard-modal__backdrop{position:absolute;inset:0;background:rgba(9,14,28,.52);backdrop-filter:blur(8px)}.guard-history-window{position:relative;display:flex;width:min(760px,calc(100vw - 44px));max-height:min(780px,calc(100vh - 60px));flex-direction:column;overflow:hidden;border:1px solid rgba(127,127,127,.2);border-radius:20px;background:var(--background-color-01,#fff);box-shadow:0 28px 80px rgba(0,0,0,.28)}.guard-history-header{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:22px 24px 18px;border-bottom:1px solid rgba(127,127,127,.14)}.guard-history-header h2{margin:0;font-size:21px}.guard-history-header p{margin:4px 0 0;color:var(--text_tertiary);font-size:12px}.guard-history-actions{display:flex;align-items:center;gap:8px}.guard-icon-button{display:grid;width:34px;height:34px;place-items:center;border-radius:50%;color:var(--text_secondary);background:rgba(127,127,127,.1);font-size:23px}.guard-history-list{overflow:auto;padding:16px 18px 22px}.guard-history-card{margin-bottom:12px;padding:16px;border:1px solid rgba(127,127,127,.15);border-radius:15px;background:color-mix(in srgb,var(--background-color-05) 88%,transparent)}.guard-history-person{display:flex;align-items:center;gap:12px}.guard-avatar{position:relative;display:grid;flex:0 0 46px;width:46px;height:46px;overflow:hidden;place-items:center;border-radius:50%;color:#fff;background:linear-gradient(145deg,#78aaff,#806bea);font-weight:700}.guard-avatar img{position:absolute;width:100%;height:100%;object-fit:cover}.guard-avatar img.is-error{display:none}.guard-person-copy{min-width:0;flex:1}.guard-person-name{overflow:hidden;font-weight:650;text-overflow:ellipsis;white-space:nowrap}.guard-person-qq{margin-top:4px;color:var(--text_tertiary);font-size:12px}.guard-source{margin-left:5px;padding:3px 6px;border-radius:6px;color:var(--text_tertiary);background:rgba(127,127,127,.1);font-size:10px;font-weight:500}.guard-source--blocked{color:#ef5c68;background:rgba(239,92,104,.13)}.guard-history-rank{display:flex;align-items:flex-end;flex-direction:column;gap:4px}.guard-history-rank strong{color:var(--text_secondary);font-size:11px}.guard-history-meta{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}.guard-history-meta div{padding:9px 11px;border-radius:9px;background:rgba(127,127,127,.07)}.guard-history-meta span{display:block;color:var(--text_tertiary);font-size:10px}.guard-history-meta strong{display:block;margin-top:3px;font-size:12px;font-weight:550}.guard-reply-record{margin-top:10px;padding:11px 12px;border-radius:10px;background:rgba(91,140,255,.07)}.guard-reply-heading{display:flex;align-items:center;justify-content:space-between;color:var(--text_secondary);font-size:11px}.guard-reply-record p{margin:7px 0 0;color:var(--text_primary);font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word}.guard-status{padding:3px 7px;border-radius:7px;font-size:10px}.guard-status--success{color:#2fd184;background:rgba(47,209,132,.15)}.guard-status--failed{color:#f26774;background:rgba(239,92,104,.15)}.guard-status--muted{color:var(--text_tertiary);background:rgba(127,127,127,.12)}.guard-history-loading,.guard-history-empty{padding:60px 20px;text-align:center;color:var(--text_tertiary)}.guard-history-loading span{display:inline-block;width:14px;height:14px;margin-right:8px;border:2px solid rgba(91,140,255,.25);border-top-color:var(--accent);border-radius:50%;animation:guard-spin .8s linear infinite}.guard-history-empty div{color:var(--text_primary);font-size:16px;font-weight:600}.guard-history-empty p{margin:7px 0 0;font-size:12px}@keyframes guard-spin{to{transform:rotate(360deg)}}
	@media(max-width:620px){.guard-settings{margin:12px}.guard-hero{align-items:flex-start;padding:18px}.guard-hero__icon{flex-basis:46px;width:46px;height:52px;font-size:18px}.guard-hero__badges{position:absolute;top:12px;right:12px}.guard-row,.guard-field-row,.guard-history-entry{gap:12px;padding:15px}.guard-history-entry{align-items:flex-start;flex-wrap:wrap}.guard-primary-button{margin-left:54px}.guard-modal{padding:10px}.guard-history-window{width:calc(100vw - 20px);max-height:calc(100vh - 20px)}.guard-history-header{padding:18px}.guard-history-list{padding:12px}.guard-history-meta{grid-template-columns:1fr}.guard-history-rank{display:none}}
	`;
}
