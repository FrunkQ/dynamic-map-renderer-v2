import type { AudioAsset } from '../types.ts';
import { FreesoundClient } from '../audio/FreesoundClient.ts';
import { freesoundConnector } from '../audio/connectors/FreesoundConnector.ts';
import type { AssetSourceConnector, AssetSearchPage } from '../audio/connectors/AssetSourceConnector.ts';
import { AudioAssetStore } from '../audio/AudioAssetStore.ts';
import { MapAssetStore } from '../maps/MapAssetStore.ts';
import { getUsedAudioAssetIds } from '../storage/assetUsage.ts';
import { downloadAsset } from '../utils/downloadAsset.ts';
import { generateId } from '../utils/id.ts';
import { iconPencil, iconDownload, iconX } from './uiIcons.ts';

// Duration filter options shown in the dropdown
const DURATION_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: '≤ 10s',   value: 10  },
  { label: '≤ 20s',   value: 20  },
  { label: '≤ 30s',   value: 30  },
  { label: '≤ 60s',   value: 60  },
  { label: '≤ 120s',  value: 120 },
  { label: 'Any length', value: null },
];

/** Standard licence options offered when a user edits an asset's attribution. */
const LICENSE_OPTIONS: string[] = [
  'CC0 (Public Domain)',
  'CC-BY',
  'CC-BY-SA',
  'CC-BY-NC',
  'CC-BY-NC-SA',
  'CC-BY-ND',
  'CC-BY-NC-ND',
  'Permission Granted',
  'Other',
];

type AssignCallback = (asset: AudioAsset) => void;

export class FreesoundModal {
  private el!:              HTMLElement;
  private previewEl:        HTMLAudioElement | null = null;
  private previewingUrl:    string | null = null;
  private onAssign:         AssignCallback;
  private selectedDuration: number | null = 30;
  /** Active search connector. v2.8 will let the modal switch between several. */
  private searchConnector:  AssetSourceConnector<any> = freesoundConnector;
  private searchResults:    any[] = [];
  private nextPageUrl:      string | null = null;
  private totalCount:       number = 0;
  /** v2.14.87 — multi-file upload queue. Each entry tracks the
   *  original File handle plus the GM-editable display name (input
   *  is pre-populated from the filename minus extension). Mirrors
   *  the Map asset upload pattern so soundboard packs can be
   *  loaded in one batch with shared attribution. */
  private uploadFiles:      { file: File; name: string }[] = [];

  constructor(onAssign: AssignCallback) {
    this.onAssign = onAssign;
    this._buildDOM();
    this._bindEvents();
  }

  open(onAssign?: AssignCallback): void {
    if (onAssign) this.onAssign = onAssign;
    this.el.hidden = false;
    this._renderLibrary();
  }

  close(): void {
    this.el.hidden = true;
    this._stopPreview();
    this._clearUpload();
  }

  // ─── DOM construction ─────────────────────────────────────────────────────

  private _buildDOM(): void {
    const overlay = document.getElementById('freesound-modal')!;
    this.el = overlay;

    // Populate duration options
    const sel = this.el.querySelector<HTMLSelectElement>('#fs-duration-select')!;
    sel.innerHTML = '';
    for (const opt of DURATION_OPTIONS) {
      const o = document.createElement('option');
      o.value       = opt.value === null ? '' : String(opt.value);
      o.textContent = opt.label;
      if (opt.value === 30) o.selected = true;
      sel.appendChild(o);
    }

    // Seed API key if saved
    const keyInput = this.el.querySelector<HTMLInputElement>('#fs-api-key')!;
    const saved = FreesoundClient.getApiKey();
    if (saved) keyInput.value = saved;
  }

  private _bindEvents(): void {
    // Close via × only — click-outside-to-dismiss intentionally disabled
    // so a stray backdrop click doesn't lose mid-session work.
    this.el.querySelector('#modal-close-btn')?.addEventListener('click', () => this.close());

    // Tab switching
    this.el.querySelectorAll('.modal-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        this.el.querySelectorAll('.modal-tab').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        const name = (tab as HTMLElement).dataset['tab']!;
        this.el.querySelectorAll<HTMLElement>('.tab-content').forEach((c) => {
          c.hidden = c.id !== `tab-${name}`;
        });
        if (name === 'library') this._renderLibrary();
      });
    });

    // Library search filter
    this.el.querySelector('#library-search')?.addEventListener('input', () => this._renderLibrary());

    // Library 'Store All' — fetch + persist every non-stored Freesound / URL asset
    this.el.querySelector('#library-store-all-btn')?.addEventListener('click', () => void this._storeAllInLibrary(false));
    // Library 'Store All Used' — same but only the assets actually referenced somewhere
    this.el.querySelector('#library-store-used-btn')?.addEventListener('click', () => void this._storeAllInLibrary(true));
    // Library 'Delete All Unused' — permanently remove every audio asset not referenced anywhere
    this.el.querySelector('#library-delete-unused-btn')?.addEventListener('click', () => void this._deleteUnusedInLibrary());

    // Library 'Attributions' — opens the global attributions modal
    this.el.querySelector('#library-attributions-btn')?.addEventListener('click', () => void this._showAttributions());

    // Cross-modal trigger: the Map asset modal raises this event when its
    // own Attributions button is clicked, so both libraries share the modal.
    window.addEventListener('dmr-show-attributions', () => void this._showAttributions());

    // Attributions modal close + click-outside (binds once at construction time)
    const attrModal = document.getElementById('attributions-modal');
    if (attrModal) {
      // Close via × only — click-outside-to-dismiss intentionally disabled.
      attrModal.querySelector('#attr-modal-close')?.addEventListener('click', () => { attrModal.hidden = true; });
      attrModal.querySelector('#attr-copy-all-btn')?.addEventListener('click', () => void this._copyAllAttributions());
    }

    // Freesound search
    this.el.querySelector('#fs-search-btn')?.addEventListener('click', () => void this._doSearch());
    this.el.querySelector<HTMLInputElement>('#fs-search-input')?.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') void this._doSearch();
    });

    // Duration select
    this.el.querySelector('#fs-duration-select')?.addEventListener('change', (e) => {
      const v = (e.target as HTMLSelectElement).value;
      this.selectedDuration = v ? Number(v) : null;
    });

    // API key save
    this.el.querySelector('#fs-save-key-btn')?.addEventListener('click', () => {
      const val = this.el.querySelector<HTMLInputElement>('#fs-api-key')!.value.trim();
      if (val) {
        FreesoundClient.setApiKey(val);
        this._setSearchStatus('API key saved.');
      }
    });

    // Upload tab
    const dropZone  = this.el.querySelector<HTMLElement>('#upload-drop-zone')!;
    const fileInput = this.el.querySelector<HTMLInputElement>('#upload-file-input')!;

    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('upload-drop-zone--over');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('upload-drop-zone--over'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('upload-drop-zone--over');
      const files = (e as DragEvent).dataTransfer?.files;
      if (files && files.length) this._handleUploadFiles(files);
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length) this._handleUploadFiles(fileInput.files);
    });

    this.el.querySelector('#upload-add-btn')?.addEventListener('click',   () => void this._addUpload());
    this.el.querySelector('#upload-clear-btn')?.addEventListener('click', () => this._clearUpload());

    // Web Links tab
    this.el.querySelector('#weblinks-add-btn')?.addEventListener('click',   () => void this._addWebLinks());
    this.el.querySelector('#weblinks-clear-btn')?.addEventListener('click', () => this._clearWebLinks());
  }

  // ─── Library tab ──────────────────────────────────────────────────────────

  private async _renderLibrary(): Promise<void> {
    const listEl  = this.el.querySelector<HTMLElement>('#library-list')!;
    const emptyEl = this.el.querySelector<HTMLElement>('#library-empty')!;
    const filter  = (this.el.querySelector<HTMLInputElement>('#library-search')?.value ?? '').toLowerCase();

    const [all, usedIds] = await Promise.all([
      AudioAssetStore.getAll(),
      getUsedAudioAssetIds(),
    ]);
    const filtered = filter ? all.filter((a) => a.name.toLowerCase().includes(filter)) : all;

    emptyEl.hidden = filtered.length > 0;
    listEl.innerHTML = '';

    for (const asset of filtered) {
      listEl.appendChild(this._libraryRow(asset, usedIds));
    }

    // Footer buttons — visible only when there's work for each.
    const storeAllBtn   = this.el.querySelector<HTMLButtonElement>('#library-store-all-btn');
    const storeUsedBtn  = this.el.querySelector<HTMLButtonElement>('#library-store-used-btn');
    const deleteBtn     = this.el.querySelector<HTMLButtonElement>('#library-delete-unused-btn');
    const allCountEl    = this.el.querySelector<HTMLElement>('#library-store-all-count');
    const usedCountEl   = this.el.querySelector<HTMLElement>('#library-store-used-count');
    const delCountEl    = this.el.querySelector<HTMLElement>('#library-delete-unused-count');
    const status        = this.el.querySelector<HTMLElement>('#library-store-all-status');
    const nonStored     = all.filter((a) => !a.locallyStored && (a.source === 'freesound' || a.source === 'web-link'));
    const nonStoredUsed = nonStored.filter((a) => usedIds.has(a.id));
    const unused        = all.filter((a) => !usedIds.has(a.id));
    if (storeAllBtn)  storeAllBtn.hidden  = nonStored.length === 0;
    if (storeUsedBtn) storeUsedBtn.hidden = nonStoredUsed.length === 0;
    if (deleteBtn)    deleteBtn.hidden    = unused.length === 0;
    if (allCountEl)   allCountEl.textContent  = nonStored.length     > 0 ? `(${nonStored.length})`     : '';
    if (usedCountEl)  usedCountEl.textContent = nonStoredUsed.length > 0 ? `(${nonStoredUsed.length})` : '';
    if (delCountEl)   delCountEl.textContent  = unused.length        > 0 ? `(${unused.length})`        : '';
    if (status)       status.textContent = '';
  }

  private async _storeAllInLibrary(onlyUsed: boolean): Promise<void> {
    const status = this.el.querySelector<HTMLElement>('#library-store-all-status');
    if (!status) return;

    const [all, usedIds] = await Promise.all([
      AudioAssetStore.getAll(),
      onlyUsed ? getUsedAudioAssetIds() : Promise.resolve(new Set<string>()),
    ]);
    const candidates = all.filter((a) =>
      !a.locallyStored
      && (a.source === 'freesound' || a.source === 'web-link')
      && (!onlyUsed || usedIds.has(a.id))
    );
    if (candidates.length === 0) return;

    const allBtn  = this.el.querySelector<HTMLButtonElement>('#library-store-all-btn');
    const usedBtn = this.el.querySelector<HTMLButtonElement>('#library-store-used-btn');
    if (allBtn)  allBtn.disabled  = true;
    if (usedBtn) usedBtn.disabled = true;

    let ok = 0;
    let fail = 0;
    for (let i = 0; i < candidates.length; i++) {
      const asset = candidates[i]!;
      status.textContent = `Storing ${i + 1} of ${candidates.length}: ${asset.name}…`;
      const success = await AudioAssetStore.store(asset);
      if (success) ok++; else fail++;
    }

    const msg = fail === 0
      ? `Stored ${ok} asset${ok !== 1 ? 's' : ''}.`
      : `Stored ${ok}; ${fail} failed (likely missing API key or broken URL).`;

    await this._renderLibrary();
    // _renderLibrary clears the status — re-set it after so the result is visible.
    if (status) status.textContent = msg;
    if (allBtn)  allBtn.disabled  = false;
    if (usedBtn) usedBtn.disabled = false;
  }

  private async _deleteUnusedInLibrary(): Promise<void> {
    const status = this.el.querySelector<HTMLElement>('#library-store-all-status');

    const [all, usedIds] = await Promise.all([
      AudioAssetStore.getAll(),
      getUsedAudioAssetIds(),
    ]);
    const unused = all.filter((a) => !usedIds.has(a.id));
    if (unused.length === 0) return;

    const ok = confirm(
      `Delete ${unused.length} unused audio asset${unused.length === 1 ? '' : 's'}?\n\n` +
      'These aren\'t referenced by any map\'s soundboard slots, marker audio sources, motion-tracker pings or soundtrack slots.\n\n' +
      'This cannot be undone.'
    );
    if (!ok) return;

    for (const asset of unused) await AudioAssetStore.delete(asset.id);

    await this._renderLibrary();
    if (status) status.textContent = `Deleted ${unused.length} unused asset${unused.length === 1 ? '' : 's'}.`;
  }

  private _libraryRow(asset: AudioAsset, usedIds: Set<string> = new Set()): HTMLElement {
    const isUnused = !usedIds.has(asset.id);
    const tags: string[] = [];
    // Educational tooltip on every tag — hover reveals what the pill
    // actually means and what the GM can do about it. Matches the
    // map-library treatment.
    if (isUnused) tags.push('<span class="sound-tag sound-tag--unused" title="No marker or soundboard slot currently uses this asset — safe to delete without breaking any active map.">Unused</span>');
    if (asset.source === 'freesound') tags.push('<span class="sound-tag sound-tag--freesound" title="Imported from Freesound. Attribution and licence are preserved automatically.">Freesound</span>');
    if (asset.source === 'web-link')  tags.push('<span class="sound-tag sound-tag--url" title="Streamed from a web URL on demand. Audio bytes live remotely; click Store to keep a local copy that travels in bundle exports.">URL</span>');
    // 'Stored' = "this asset travels in bundle exports". Shown on any
    // locallyStored asset — Uploads (always stored), Freesound/URL items
    // promoted via Store, and the built-in tracker pings.
    if (asset.locallyStored) {
      tags.push('<span class="sound-tag sound-tag--local" title="The audio bytes are saved locally in your browser\'s database. Travels with bundle exports (.mappadux save files) so other GMs / other devices get the actual sound, not just a link.">Stored</span>');
    }
    const tagsHtml = tags.join('');

    // Show a Store button only when the asset isn't yet locally stored.
    const storeBtnHtml = asset.locallyStored
      ? ''
      : `<button class="btn btn--ghost btn--xs sound-store-btn" title="Download the audio bytes and keep a local copy. After storing, this sound travels with your bundle (.mappadux) exports so other GMs or other devices get the actual audio, not just a broken link.">Store</button>`;
    // Download button — only meaningful when we already have the blob locally.
    const downloadBtnHtml = asset.locallyStored
      ? `<button class="btn btn--ghost btn--xs sound-download-btn ui-icon-btn" title="Save this audio file to your downloads folder — useful for archiving outside Mappadux or sharing the raw file.">${iconDownload()}</button>`
      : '';

    // Freesound attributions are locked (the API supplies them); Upload + Web Link
    // rows are editable so users can record where the audio came from. Edit
    // affordance sits next to the licence text since that's what it edits.
    const editable = asset.source !== 'freesound';
    const editIconHtml = editable
      ? `<button class="sound-edit-btn ui-icon-btn" title="Edit licence and attribution. Helps you stay credit-clean when sharing bundles or projecting attributions.">${iconPencil()}</button>`
      : '';

    const row = document.createElement('div');
    row.className = 'sound-row-wrap';
    row.innerHTML = `
      <div class="sound-row">
        <div class="sound-row-info">
          <span class="sound-name">${this._esc(asset.name)}</span>
          ${tagsHtml ? `<span class="sound-tags-row">${tagsHtml}</span>` : ''}
          <span class="sound-meta-row">
            <span class="sound-meta">${this._esc(asset.license ?? asset.source)}</span>
            ${editIconHtml}
          </span>
        </div>
        <div class="sound-row-actions">
          <button class="btn btn--ghost btn--xs sound-preview-btn" data-url="" title="Listen to this sound right here without committing to it — preview audio plays in the library, not on player views.">▶ Preview</button>
          ${storeBtnHtml}
          ${downloadBtnHtml}
          <button class="btn btn--primary btn--xs sound-use-btn" title="Assign this sound to the current target — a soundboard slot when opened from the soundboard, or attach to a marker when opened from there.">Use</button>
          <button class="btn btn--danger btn--xs sound-del-btn ui-icon-btn" title="Remove the asset from your library. Any soundboard slots or markers still pointing at it will go silent.">${iconX()}</button>
        </div>
      </div>
      ${editable ? `
        <div class="sound-row-edit" hidden>
          <div class="sound-edit-row">
            <label>Licence</label>
            <select class="sound-edit-license">
              ${LICENSE_OPTIONS.map((l) => `<option value="${this._esc(l)}"${asset.license === l ? ' selected' : ''}>${this._esc(l)}</option>`).join('')}
            </select>
          </div>
          <div class="sound-edit-row">
            <label>Attribution</label>
            <input type="text" class="sound-edit-attribution" placeholder='e.g. "Sound: My Recording" by Author' value="${this._esc(asset.attribution ?? '')}" />
          </div>
          <div class="sound-edit-row">
            <label>Link</label>
            <input type="url" class="sound-edit-link" placeholder="https://… (optional)" value="${this._esc(asset.attributionLink ?? asset.sourceUrl ?? '')}" />
          </div>
          <div class="sound-edit-actions">
            <button class="btn btn--primary btn--xs sound-edit-save">Save</button>
            <button class="btn btn--ghost btn--xs sound-edit-cancel">Cancel</button>
          </div>
        </div>
      ` : ''}
    `;

    const previewBtn = row.querySelector<HTMLButtonElement>('.sound-preview-btn')!;
    const useBtn     = row.querySelector<HTMLButtonElement>('.sound-use-btn')!;
    const delBtn     = row.querySelector<HTMLButtonElement>('.sound-del-btn')!;
    const storeBtn   = row.querySelector<HTMLButtonElement>('.sound-store-btn');
    const editBtn    = row.querySelector<HTMLButtonElement>('.sound-edit-btn');
    const editPanel  = row.querySelector<HTMLElement>('.sound-row-edit');

    previewBtn.addEventListener('click', async () => {
      const blob = await AudioAssetStore.getBlob(asset);
      if (!blob) { previewBtn.textContent = '⚠ Missing'; return; }
      const url = URL.createObjectURL(blob);
      this._previewAudio(url, previewBtn);
    });

    useBtn.addEventListener('click', () => {
      this.onAssign(asset);
      this.close();
    });

    storeBtn?.addEventListener('click', async () => {
      storeBtn.disabled    = true;
      storeBtn.textContent = 'Storing…';
      const ok = await AudioAssetStore.store(asset);
      if (ok) {
        await this._renderLibrary(); // re-render so the row refreshes with Local tag, no Store button
      } else {
        storeBtn.disabled    = false;
        storeBtn.textContent = '⚠ Failed';
        setTimeout(() => { storeBtn.textContent = 'Store'; }, 2000);
      }
    });

    delBtn.addEventListener('click', async () => {
      if (!confirm(`Remove "${asset.name}" from your library?`)) return;
      await AudioAssetStore.delete(asset.id);
      await this._renderLibrary();
    });

    row.querySelector<HTMLButtonElement>('.sound-download-btn')?.addEventListener('click', async () => {
      const blob = await AudioAssetStore.getBlob(asset);
      if (!blob) return;
      // Best-effort filename: append a sensible extension based on mime.
      const ext = blob.type.includes('mpeg') ? '.mp3'
                : blob.type.includes('wav')  ? '.wav'
                : blob.type.includes('ogg')  ? '.ogg'
                : blob.type.includes('webm') ? '.webm'
                : '';
      const baseName = asset.name.replace(/[\\/:*?"<>|]+/g, '_');
      const filename = baseName.toLowerCase().endsWith(ext) ? baseName : `${baseName}${ext}`;
      await downloadAsset(filename, blob);
    });

    editBtn?.addEventListener('click', () => {
      if (editPanel) editPanel.hidden = !editPanel.hidden;
    });

    row.querySelector<HTMLButtonElement>('.sound-edit-cancel')?.addEventListener('click', () => {
      if (editPanel) editPanel.hidden = true;
    });

    row.querySelector<HTMLButtonElement>('.sound-edit-save')?.addEventListener('click', async () => {
      const license     = row.querySelector<HTMLSelectElement>('.sound-edit-license')?.value ?? asset.license;
      const attribution = row.querySelector<HTMLInputElement>('.sound-edit-attribution')?.value.trim() ?? '';
      const link        = row.querySelector<HTMLInputElement>('.sound-edit-link')?.value.trim() ?? '';
      const patch: Partial<AudioAsset> = {};
      if (license)     patch.license         = license;
      if (attribution) patch.attribution     = attribution;
      if (link)        patch.attributionLink = link;
      await AudioAssetStore.update(asset.id, patch);
      await this._renderLibrary();
    });

    return row;
  }

  // ─── Freesound search tab ─────────────────────────────────────────────────

  private async _doSearch(): Promise<void> {
    const query = this.el.querySelector<HTMLInputElement>('#fs-search-input')!.value.trim();
    if (!query) return;

    if (this.searchConnector.requiresConfig && !this.searchConnector.isConfigured()) {
      this._setSearchStatus('No API key set — paste one below first.');
      return;
    }

    this._setSearchStatus('Searching…');
    const resultsEl = this.el.querySelector<HTMLElement>('#fs-results')!;
    resultsEl.innerHTML = '';
    this.searchResults = [];
    this.nextPageUrl   = null;
    this.totalCount    = 0;

    try {
      const page = await this.searchConnector.search(query, { maxDurationSecs: this.selectedDuration });
      if (page.results.length === 0) {
        this._setSearchStatus('No results found.');
        return;
      }
      this._appendPage(page);
    } catch (err) {
      this._setSearchStatus(`Error: ${(err as Error).message}`);
    }
  }

  private async _loadMore(): Promise<void> {
    if (!this.nextPageUrl) return;
    const btn = this.el.querySelector<HTMLButtonElement>('#fs-more-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }

    try {
      const page = await this.searchConnector.fetchPage(this.nextPageUrl);
      this._appendPage(page);
    } catch (err) {
      this._setSearchStatus(`Error: ${(err as Error).message}`);
      if (btn) { btn.disabled = false; btn.textContent = this._moreLabel(); }
    }
  }

  private _appendPage(page: AssetSearchPage<any>): void {
    const resultsEl = this.el.querySelector<HTMLElement>('#fs-results')!;

    // Remove existing More button before appending new rows
    resultsEl.querySelector('#fs-more-btn')?.remove();

    this.searchResults.push(...page.results);
    this.nextPageUrl = page.nextUrl;
    this.totalCount  = page.count;

    for (const r of page.results) {
      resultsEl.appendChild(this._resultRow(r));
    }

    const shown = this.searchResults.length;
    if (page.nextUrl) {
      this._setSearchStatus(`Showing ${shown} of ${this.totalCount}`);
      const btn = document.createElement('button');
      btn.id        = 'fs-more-btn';
      btn.className = 'btn btn--ghost btn--sm fs-more-btn';
      btn.textContent = this._moreLabel();
      btn.addEventListener('click', () => void this._loadMore());
      resultsEl.appendChild(btn);
    } else {
      this._setSearchStatus(shown === this.totalCount
        ? `${this.totalCount} result${this.totalCount !== 1 ? 's' : ''}`
        : `Showing ${shown} of ${this.totalCount}`);
    }
  }

  private _moreLabel(): string {
    const remaining = this.totalCount - this.searchResults.length;
    return `More results… (${remaining} remaining)`;
  }

  private _resultRow(result: any): HTMLElement {
    const data = this.searchConnector.resultRow(result);
    const row = document.createElement('div');
    row.className = 'sound-row';
    row.innerHTML = `
      <div class="sound-row-info">
        <span class="sound-name">${this._esc(data.name)}</span>
        <span class="sound-meta">${this._esc(data.meta)} ·
          <span class="sound-license ${data.needsAttribution ? 'sound-license--attrib' : ''}">${this._esc(data.license)}</span>
        </span>
        ${data.needsAttribution && data.attribution
          ? `<span class="sound-attrib-hint">Attribution required: "${this._esc(data.attribution)}"</span>`
          : ''}
      </div>
      <div class="sound-row-actions">
        <button class="btn btn--ghost btn--xs sound-preview-btn">▶ Preview</button>
        <button class="btn btn--primary btn--xs sound-import-btn">Import</button>
      </div>
    `;

    const previewBtn = row.querySelector<HTMLButtonElement>('.sound-preview-btn')!;
    const importBtn  = row.querySelector<HTMLButtonElement>('.sound-import-btn')!;

    previewBtn.addEventListener('click', () => {
      this._previewAudio(data.previewUrl, previewBtn);
    });

    importBtn.addEventListener('click', async () => {
      importBtn.disabled = true;
      importBtn.textContent = 'Importing…';
      try {
        const id    = generateId();
        const asset = this.searchConnector.toAudioAsset(result, id);
        // Save metadata only — Freesound assets are URL-like by default. Blob
        // is fetched on demand into the runtime cache; click Store in My
        // Library to make the asset offline-usable + portable in bundle exports.
        await AudioAssetStore.saveMetadataOnly(asset);
        this.onAssign(asset);
        this.close();
      } catch (err) {
        importBtn.disabled = false;
        importBtn.textContent = 'Import';
        this._setSearchStatus(`Import failed: ${(err as Error).message}`);
      }
    });

    return row;
  }

  // ─── Audio preview ────────────────────────────────────────────────────────

  private _previewAudio(url: string, btn: HTMLButtonElement): void {
    if (this.previewingUrl === url) {
      this._stopPreview();
      btn.textContent = '▶ Preview';
      return;
    }
    this._stopPreview();

    this.previewEl = new Audio(url);
    this.previewEl.volume = 0.6;
    this.previewingUrl = url;
    btn.textContent = '⏹ Stop';

    this.previewEl.addEventListener('ended', () => {
      btn.textContent = '▶ Preview';
      this.previewingUrl = null;
    });

    void this.previewEl.play().catch(() => {
      btn.textContent = '▶ Preview';
    });
  }

  private _stopPreview(): void {
    if (this.previewEl) {
      this.previewEl.pause();
      this.previewEl = null;
    }
    this.previewingUrl = null;
    // Reset all preview buttons
    this.el.querySelectorAll('.sound-preview-btn').forEach((b) => {
      if ((b as HTMLButtonElement).textContent?.startsWith('⏹')) {
        (b as HTMLButtonElement).textContent = '▶ Preview';
      }
    });
  }

  private _setSearchStatus(msg: string): void {
    const el = this.el.querySelector<HTMLElement>('#fs-status');
    if (el) el.textContent = msg;
  }

  // ─── Upload tab ───────────────────────────────────────────────────────────

  /** v2.14.87 — accept one or more files, append to queue, show
   *  the file-info section with a per-file row + bulk attribution.
   *  Mirrors MapAssetModal._handleUploadFiles. */
  private _handleUploadFiles(filesArg: FileList | File[]): void {
    const files = Array.from(filesArg);
    for (const file of files) {
      // Loose check — browsers vary on file.type for audio. The
      // AudioContext decode in AudioAssetStore.save will reject
      // anything it can't actually play.
      this.uploadFiles.push({
        file,
        name: file.name.replace(/\.[^.]+$/, ''),
      });
    }
    if (this.uploadFiles.length === 0) return;
    // Populate the bulk-attribution licence dropdown once on first show.
    const licenseSel = this.el.querySelector<HTMLSelectElement>('#upload-bulk-license');
    if (licenseSel && licenseSel.options.length === 0) {
      licenseSel.innerHTML = '<option value="">— No licence picked —</option>' +
        LICENSE_OPTIONS.map((l) => `<option value="${this._esc(l)}">${this._esc(l)}</option>`).join('');
    }
    this.el.querySelector<HTMLElement>('#upload-drop-zone')!.hidden = true;
    this.el.querySelector<HTMLElement>('#upload-file-info')!.hidden = false;
    this._renderUploadQueue();
  }

  /** Re-render the queue list — one row per pending file with name
   *  input + remove button. */
  private _renderUploadQueue(): void {
    const queue = this.el.querySelector<HTMLElement>('#upload-queue');
    if (!queue) return;
    queue.innerHTML = '';
    this.uploadFiles.forEach((entry, idx) => {
      const row = document.createElement('div');
      row.className = 'map-upload-queue-row';
      row.innerHTML = `
        <input type="text" class="map-upload-queue-name" placeholder="Sound name…" />
        <span class="map-upload-queue-filename"></span>
        <button type="button" class="btn btn--ghost btn--xs map-upload-queue-remove ui-icon-btn" title="Remove this file from the queue."></button>
      `;
      const nameInput = row.querySelector<HTMLInputElement>('.map-upload-queue-name')!;
      nameInput.value = entry.name;
      nameInput.addEventListener('input', () => {
        const e = this.uploadFiles[idx];
        if (e) e.name = nameInput.value;
      });
      const fnSpan = row.querySelector<HTMLElement>('.map-upload-queue-filename')!;
      fnSpan.textContent = entry.file.name;
      fnSpan.title = `${entry.file.name} · ${(entry.file.size / 1024 / 1024).toFixed(1)} MB`;
      const removeBtn = row.querySelector<HTMLButtonElement>('.map-upload-queue-remove')!;
      // Inline SVG X — same flat-stroke icon used across the library
      // chrome. Avoids a cross-module import for one button.
      removeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
      removeBtn.addEventListener('click', () => {
        this.uploadFiles.splice(idx, 1);
        if (this.uploadFiles.length === 0) {
          this._clearUpload();
        } else {
          this._renderUploadQueue();
        }
      });
      queue.appendChild(row);
    });
  }

  private _clearUpload(): void {
    this.uploadFiles = [];
    const fileInput = this.el.querySelector<HTMLInputElement>('#upload-file-input');
    if (fileInput) fileInput.value = '';
    const dropZone = this.el.querySelector<HTMLElement>('#upload-drop-zone');
    const fileInfo = this.el.querySelector<HTMLElement>('#upload-file-info');
    if (dropZone) dropZone.hidden = false;
    if (fileInfo) fileInfo.hidden = true;
    // Clear bulk attribution inputs too — fresh slate on next batch.
    const sel  = this.el.querySelector<HTMLSelectElement>('#upload-bulk-license');
    const attr = this.el.querySelector<HTMLInputElement>('#upload-bulk-attribution');
    const link = this.el.querySelector<HTMLInputElement>('#upload-bulk-link');
    if (sel)  sel.value  = '';
    if (attr) attr.value = '';
    if (link) link.value = '';
    const queue = this.el.querySelector<HTMLElement>('#upload-queue');
    if (queue) queue.innerHTML = '';
  }

  private async _addUpload(): Promise<void> {
    if (this.uploadFiles.length === 0) return;
    const addBtn = this.el.querySelector<HTMLButtonElement>('#upload-add-btn');
    if (addBtn) { addBtn.disabled = true; addBtn.textContent = `Adding 0 / ${this.uploadFiles.length}…`; }

    // Pull bulk attribution once — applied to every file in the batch.
    const bulkLicense     = this.el.querySelector<HTMLSelectElement>('#upload-bulk-license')?.value.trim()     ?? '';
    const bulkAttribution = this.el.querySelector<HTMLInputElement>('#upload-bulk-attribution')?.value.trim() ?? '';
    const bulkLink        = this.el.querySelector<HTMLInputElement>('#upload-bulk-link')?.value.trim()        ?? '';

    let added = 0;
    const total = this.uploadFiles.length;
    let lastAsset: AudioAsset | null = null;
    const queue = [...this.uploadFiles];
    for (const entry of queue) {
      try {
        const name = entry.name.trim() || entry.file.name.replace(/\.[^.]+$/, '');
        const asset: AudioAsset = {
          id:            generateId(),
          name,
          source:        'upload',
          locallyStored: true,
          // Bulk licence wins when set; otherwise fall back to the
          // pre-bulk default so existing single-file flow looks the
          // same when no bulk attribution is filled in.
          license:       bulkLicense || 'Unknown / Manual import',
          ...(bulkAttribution ? { attribution:     bulkAttribution } : {}),
          ...(bulkLink        ? { attributionLink: bulkLink        } : {}),
          addedAt:       Date.now(),
        };
        await AudioAssetStore.save(asset, entry.file);
        lastAsset = asset;
        added++;
        if (addBtn) addBtn.textContent = `Adding ${added} / ${total}…`;
      } catch (err) {
        alert(`${entry.file.name}: ${(err as Error).message}`);
      }
    }
    if (addBtn) { addBtn.disabled = false; addBtn.textContent = 'Add All to Library'; }
    this._clearUpload();
    if (added > 0) {
      // Single-file legacy behaviour: assign the (only) new asset
      // to the caller + close the modal. For multi-file batches the
      // caller's slot can only hold one anyway, so we hand back the
      // LAST added; the rest sit in the library awaiting reuse.
      if (lastAsset) this.onAssign(lastAsset);
      this.close();
    }
  }

  // ─── Attributions modal ───────────────────────────────────────────────────

  private async _showAttributions(): Promise<void> {
    const modal = document.getElementById('attributions-modal');
    if (!modal) return;
    const { ImageAssetStore } = await import('../images/ImageAssetStore.ts');
    const [audioList, mapList, imageList, fontList] = await Promise.all([
      AudioAssetStore.getAttributions(),
      MapAssetStore.getAttributions(),
      ImageAssetStore.getAttributions(),
      ImageAssetStore.getFontAttributions(),
    ]);
    const bodyEl = modal.querySelector('#attr-list')!;
    bodyEl.innerHTML = '';

    if (audioList.length === 0 && mapList.length === 0 && imageList.length === 0 && fontList.length === 0) {
      bodyEl.innerHTML = '<p class="attr-empty">No assets in library yet.</p>';
    } else {
      this._appendAttrSection(bodyEl, 'Audio assets', audioList);
      this._appendAttrSection(bodyEl, 'Map assets',   mapList);
      this._appendAttrSection(bodyEl, 'Image assets', imageList);
      this._appendAttrSection(bodyEl, 'Fonts',        fontList);
    }
    const status = modal.querySelector<HTMLElement>('#attr-copy-status');
    if (status) status.textContent = '';
    modal.hidden = false;
  }

  private _appendAttrSection(
    parent: Element,
    heading: string,
    list: Array<{ name: string; attribution: string; license: string; pageUrl: string }>,
  ): void {
    if (list.length === 0) return;
    const h = document.createElement('h4');
    h.className = 'attr-section-heading';
    h.textContent = heading;
    parent.appendChild(h);
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'attr-row';
      const linkHtml = item.pageUrl
        ? ` <a href="${this._esc(item.pageUrl)}" target="_blank" rel="noopener" class="attr-link">Link ↗</a>`
        : '';
      row.innerHTML = `
        <span class="attr-text">${this._esc(item.attribution)}</span>
        <span class="attr-license ${item.license.startsWith('CC0') ? '' : 'attr-license--required'}">${this._esc(item.license)}</span>${linkHtml}
      `;
      parent.appendChild(row);
    }
  }

  /** Build a clipboard-friendly attribution block for the user's docs / credits. */
  private async _copyAllAttributions(): Promise<void> {
    const modal  = document.getElementById('attributions-modal');
    const status = modal?.querySelector<HTMLElement>('#attr-copy-status') ?? null;
    const { ImageAssetStore } = await import('../images/ImageAssetStore.ts');
    const [audioList, mapList, imageList, fontList] = await Promise.all([
      AudioAssetStore.getAttributions(),
      MapAssetStore.getAttributions(),
      ImageAssetStore.getAttributions(),
      ImageAssetStore.getFontAttributions(),
    ]);
    if (audioList.length === 0 && mapList.length === 0 && imageList.length === 0 && fontList.length === 0) {
      if (status) status.textContent = 'Nothing to copy.';
      return;
    }

    const formatRow = (item: { name: string; attribution: string; license: string; pageUrl: string }, kind: string) => {
      const parts = [`"${item.name}"`];
      const fallback = `${kind}: "${item.name}" — ${item.license || 'Unknown'}`;
      if (item.attribution && item.attribution !== fallback) parts.push(item.attribution);
      if (item.license) parts.push(item.license);
      if (item.pageUrl) parts.push(item.pageUrl);
      return parts.join(' — ');
    };

    const lines: string[] = [];
    if (audioList.length > 0) {
      lines.push('Audio assets used in map pack:', '');
      for (const item of audioList) lines.push(formatRow(item, 'Sound'));
      lines.push('');
    }
    if (mapList.length > 0) {
      lines.push('Map assets used in map pack:', '');
      for (const item of mapList) lines.push(formatRow(item, 'Map'));
      lines.push('');
    }
    if (imageList.length > 0) {
      lines.push('Image assets used in map pack:', '');
      for (const item of imageList) lines.push(formatRow(item, 'Icon'));
      lines.push('');
    }
    if (fontList.length > 0) {
      lines.push('Fonts (bundled + user-added Google Fonts):', '');
      for (const item of fontList) lines.push(formatRow(item, 'Font'));
    }
    const text = lines.join('\n').trimEnd();
    const total = audioList.length + mapList.length + imageList.length + fontList.length;
    try {
      await navigator.clipboard.writeText(text);
      if (status) status.textContent = `Copied ${total} entr${total === 1 ? 'y' : 'ies'} to clipboard.`;
    } catch {
      if (status) status.textContent = 'Copy failed — see console.';
      console.log('[Attributions]\n', text);
    }
  }

  // ─── Web Links tab ────────────────────────────────────────────────────────

  private _clearWebLinks(): void {
    const ta = this.el.querySelector<HTMLTextAreaElement>('#weblinks-input');
    const results = this.el.querySelector<HTMLElement>('#weblinks-results');
    if (ta) ta.value = '';
    if (results) results.innerHTML = '';
  }

  private async _addWebLinks(): Promise<void> {
    const ta      = this.el.querySelector<HTMLTextAreaElement>('#weblinks-input');
    const results = this.el.querySelector<HTMLElement>('#weblinks-results');
    const addBtn  = this.el.querySelector<HTMLButtonElement>('#weblinks-add-btn');
    if (!ta || !results || !addBtn) return;

    const urls = ta.value.split(/[\s,]+/).map((u) => u.trim()).filter(Boolean);
    if (urls.length === 0) return;

    results.innerHTML = '';
    addBtn.disabled    = true;
    addBtn.textContent = 'Validating…';

    let added = 0;
    for (const url of urls) {
      const row = document.createElement('div');
      row.className = 'weblinks-result weblinks-result--busy';
      row.textContent = `… ${url}`;
      results.appendChild(row);

      const probe = await _probeAudioUrl(url);
      if (!probe.ok) {
        row.className   = 'weblinks-result weblinks-result--fail';
        row.textContent = `✗ ${url} — ${probe.error}`;
        continue;
      }

      const name = _nameFromUrl(url);
      const asset: AudioAsset = {
        id:            generateId(),
        name,
        source:        'web-link',
        locallyStored: false,
        sourceUrl:     url,
        license:       'Unknown — provide attribution in your library',
        durationSecs:  probe.durationSecs,
        addedAt:       Date.now(),
      };
      try {
        await AudioAssetStore.saveMetadataOnly(asset);
        row.className   = 'weblinks-result weblinks-result--ok';
        row.textContent = `✓ ${name} — added`;
        added++;
      } catch (err) {
        row.className   = 'weblinks-result weblinks-result--fail';
        row.textContent = `✗ ${url} — could not save: ${(err as Error).message}`;
      }
    }

    addBtn.disabled    = false;
    addBtn.textContent = 'Validate & Add';
    if (added > 0) ta.value = '';
  }

  private _esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
}

// ── Web-link helpers ──────────────────────────────────────────────────────────

/**
 * Probe a URL by asking an Audio element to load its metadata. Resolves with
 * the duration (in whole seconds) on success, or an error message on failure.
 * Times out after 15s.
 */
function _probeAudioUrl(url: string): Promise<{ ok: true; durationSecs: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: { ok: true; durationSecs: number } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    try {
      const a = new Audio();
      a.preload = 'metadata';
      a.crossOrigin = 'anonymous';
      const timeout = setTimeout(() => finish({ ok: false, error: 'Timed out' }), 15_000);
      a.onloadedmetadata = () => {
        clearTimeout(timeout);
        finish({ ok: true, durationSecs: Math.round(a.duration || 0) });
      };
      a.onerror = () => {
        clearTimeout(timeout);
        finish({ ok: false, error: 'Could not load audio (CORS, 404, or wrong file type)' });
      };
      a.src = url;
    } catch (err) {
      finish({ ok: false, error: (err as Error).message });
    }
  });
}

/** Best-effort display name from a URL — last path segment, decoded, ext stripped. */
function _nameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    const decoded = decodeURIComponent(last).replace(/\.[^.]+$/, '').trim();
    return decoded || u.hostname || 'Web Link Audio';
  } catch {
    return 'Web Link Audio';
  }
}
