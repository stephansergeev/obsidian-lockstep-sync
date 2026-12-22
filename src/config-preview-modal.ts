// SPDX-License-Identifier: MIT

import { App, Modal, Notice, Setting } from "obsidian";
import { CONFIG_MAX_FILE_BYTES, type ConfigPreview, type ConfigSync, type FirstRunChoice, type PreviewAction } from "./config-sync";
import { t } from "./i18n";

const ORDER: PreviewAction[] = ["different", "download", "upload", "same", "too-large"];

const LABEL: Record<PreviewAction, Parameters<typeof t>[0]> = {
	different: "config.preview.different",
	download: "config.preview.download",
	upload: "config.preview.upload",
	same: "config.preview.same",
	"too-large": "config.preview.tooLarge",
};

function size(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * What turning on config sync would do, and the only way to turn it on.
 *
 * Everything is listed before anything is written. Files that differ on the two
 * sides get one answer for all of them, and the version that loses is backed up.
 */
export class ConfigPreviewModal extends Modal {
	private preview: ConfigPreview | null = null;
	private busy = false;

	constructor(
		app: App,
		private config: ConfigSync,
		private onEnabled: () => void,
	) {
		super(app);
	}

	override onOpen(): void {
		this.contentEl.empty();
		new Setting(this.contentEl).setName(t("config.preview.title")).setHeading();
		this.contentEl.createEl("p", { text: t("config.preview.loading") });
		void this.load();
	}

	private async load(): Promise<void> {
		try {
			this.preview = await this.config.preview();
			this.render();
		} catch (e) {
			this.contentEl.empty();
			new Setting(this.contentEl).setName(t("config.preview.title")).setHeading();
			this.contentEl.createEl("p", { text: t("config.failed", { message: e instanceof Error ? e.message : String(e) }) });
		}
	}

	private render(): void {
		const preview = this.preview;
		if (!preview) return;
		const { contentEl } = this;
		contentEl.empty();
		new Setting(contentEl).setName(t("config.preview.title")).setHeading();
		contentEl.createEl("p", {
			text: t("config.preview.intro", { max: size(CONFIG_MAX_FILE_BYTES) }),
			cls: "setting-item-description",
		});

		for (const action of ORDER) {
			const items = preview.items.filter((i) => i.action === action);
			if (items.length === 0) continue;
			const bytes = items.reduce((sum, i) => sum + i.size, 0);
			const details = contentEl.createEl("details");
			details.createEl("summary", {
				text: t(LABEL[action], { count: items.length, size: size(bytes) }),
			});
			const list = details.createEl("ul");
			for (const item of [...items].sort((a, b) => a.path.localeCompare(b.path))) {
				list.createEl("li", { text: `${item.path} (${size(item.size)})` });
			}
		}

		// Every file over the cap has to be excluded before anything syncs; there is
		// no turning on with one of them silently left out.
		if (preview.items.some((i) => i.action === "too-large")) {
			contentEl.createEl("p", { text: t("config.preview.blocked"), cls: "mod-warning" });
			return;
		}

		const differing = preview.items.filter((i) => i.action === "different").length;
		const row = new Setting(contentEl);
		if (differing > 0) {
			row.setDesc(t("config.preview.choose", { count: differing }));
			row.addButton((b) =>
				b.setButtonText(t("config.preview.useServer")).onClick(() => void this.enable("server")),
			);
			row.addButton((b) =>
				b.setButtonText(t("config.preview.useLocal")).onClick(() => void this.enable("local")),
			);
		} else {
			row.addButton((b) =>
				b.setCta().setButtonText(t("config.preview.enable")).onClick(() => void this.enable("server")),
			);
		}
	}

	private async enable(choice: FirstRunChoice): Promise<void> {
		if (!this.preview || this.busy) return;
		this.busy = true;
		// Checking the folder again and fetching what the server wins takes a while;
		// say so at once, or the button looks dead and gets pressed again.
		this.contentEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
		this.contentEl.createEl("p", { text: t("config.preview.working") });
		try {
			await this.config.enable(this.preview, choice);
			this.close();
			// The first run, which uploads everything new, goes on in the background.
			this.onEnabled();
		} catch (e) {
			new Notice(t("config.failed", { message: e instanceof Error ? e.message : String(e) }), 10000);
			this.busy = false;
			// The folder or the server may have moved on; show what is true now.
			void this.load();
		}
	}
}
