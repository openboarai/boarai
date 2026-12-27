/**
 * File Explorer components for the Sessions page.
 *
 * FileTreePanel  — lazy-loading directory tree pinned under the session list
 *                  (left sidebar). Data comes from the existing FS browse API
 *                  (store.api.fsBrowse); the root follows the session workspace.
 * FileViewerPane — IDE-style viewer/editor placed left of the chat column.
 *                  Tabs + line numbers + syntax highlighting (reuses the
 *                  zero-dependency mdHighlight tokenizer from sessions.js) and
 *                  a draft/edit mode whose save path calls store.api.fsWrite
 *                  (backend endpoint lands in phase 2).
 *
 * Both are plain options objects exposed as global lexical bindings so
 * pages/sessions.js can register them in `components`.
 */

// Extension groups share immutable badge descriptors and syntax names.
const FM_TYPES = Object.create(null);
const FM_COLORS = {
  blue: 'bg-primary-500/10 text-primary-700 dark:text-primary-300',
  gold: 'bg-sun-400/20 text-sun-800 dark:text-sun-300',
  mint: 'bg-mint-500/10 text-mint-800 dark:text-mint-300',
  gray: 'bg-gray-500/10 text-gray-700 dark:text-gray-300',
  red: 'bg-red-500/10 text-red-700 dark:text-red-300',
};
for (const [extensions, text, color, lang = ''] of [
  ['py', 'PY', 'blue', 'python'], ['js mjs cjs jsx', 'JS', 'gold', 'javascript'],
  ['ts tsx', 'TS', 'blue', 'typescript'], ['json', '{}', 'mint', 'json'],
  ['md', 'MD', 'blue'], ['html htm', '<>', 'gold', 'html'], ['vue', 'VU', 'mint', 'html'],
  ['css scss less', '#', 'blue', 'css'], ['yml yaml', 'Y', 'gold', 'yaml'],
  ['sh bash', '$', 'mint', 'bash'], ['sql', 'SQ', 'blue', 'sql'],
  ['c', 'C', 'gray', 'c'], ['h', 'H', 'gray', 'c'], ['cpp hpp', 'C+', 'blue', 'cpp'],
  ['go', 'GO', 'blue', 'go'], ['rs', 'RS', 'gold', 'rust'], ['java', 'JV', 'red', 'java'],
  ['cs', 'CS', 'gray', 'csharp'], ['zip', 'ZIP', 'gold'], ['pdf', 'PDF', 'red'], ['txt', 'TX', 'gray'],
  ['png jpg jpeg gif webp bmp ico svg', 'IMG', 'blue'],
]) {
  const badge = { text, cls: FM_COLORS[color], lang };
  for (const ext of extensions.split(' ')) FM_TYPES[ext] = badge;
}

function fmExt(name) {
  const i = String(name || '').lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

function fmBadge(name) {
  const ext = fmExt(name);
  return FM_TYPES[ext] || { text: ext.slice(0, 2).toUpperCase() || '·', cls: FM_COLORS.gray };
}

const FM_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico']);

function fmIsImage(name) {
  return FM_IMAGE_EXTS.has(fmExt(name));
}

function fmFormatBytes(size) {
  const n = Number(size);
  if (!isFinite(n) || n < 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

/* sessions.js declares mdHighlight as a top-level function of a classic
   script, so it lands on window once that file evaluates (always before any
   user interaction). Fall back to plain escaping if it is ever missing. */
function fmHighlight(code, lang) {
  if (typeof window.mdHighlight === 'function') return window.mdHighlight(code, lang);
  return String(code ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// ---------------------------------------------------------------------------
// FileTreePanel
// ---------------------------------------------------------------------------
const FileTreePanel = {
  name: 'FileTreePanel',
  props: {
    sessionId: { type: String, default: '' },
    rootPath: { type: String, default: '' },
  },
  emits: ['open-file', 'collapse'],
  data() {
    return {
      nodes: Object.create(null),
      search: '',
      activePath: '',
    };
  },
  computed: {
    workspaceKey() { return this.sessionId + '\0' + this.rootPath; },
    root() { return this.nodes[this.rootPath]; },
    listing() {
      let truncated = !!this.root?.truncated;
      const rows = [], seen = new Set([this.rootPath]);
      const walk = (path, depth) => {
        const node = this.nodes[path];
        if (!node || !node.children) return;
        for (const childPath of node.children) {
          const child = this.nodes[childPath];
          // Junctions and symbolic links can resolve back to an ancestor.
          if (!child || seen.has(childPath)) continue;
          seen.add(childPath);
          const { name, type, size, expanded, loading } = child;
          rows.push({ path: childPath, name, type, size, depth, expanded, loading, matchName: name.toLowerCase() });
          if (child.type === 'dir') {
            if (child.expanded && child.error) {
              rows.push({ path: childPath + '\u0000err', name: child.error, type: 'error', dirPath: childPath, depth: depth + 1 });
            } else if (child.expanded) {
              truncated ||= !!child.truncated;
              walk(childPath, depth + 1);
            }
          }
        }
      };
      if (this.rootPath) walk(this.rootPath, 0);
      return { rows, truncated };
    },
    visibleRows() {
      const { rows } = this.listing;
      const q = this.search.trim().toLowerCase();
      if (!q) return rows;
      return rows.filter((r) => r.matchName?.includes(q));
    },
  },
  watch: {
    workspaceKey: { immediate: true, handler: 'resetAndLoad' },
  },
  beforeUnmount() { clearTimeout(this._fmRefreshTimer); },
  methods: {
    badge: fmBadge,
    fmtSize: fmFormatBytes,
    resetAndLoad() {
      clearTimeout(this._fmRefreshTimer);
      this.nodes = Object.create(null);
      this.activePath = this.search = '';
      if (this.sessionId && this.rootPath) return this.refresh();
    },
    async browse(path) {
      const nodes = this.nodes;
      const node = nodes[path];
      if (!node || node.loading) return;
      node.loading = true;
      node.error = '';
      try {
        const data = await window.BoarAiStore.api.fsBrowse(path, false);
        // An older response must never populate the next workspace.
        if (nodes !== this.nodes || nodes[path] !== node) return;
        node.children = data.entries.map(entry => {
          if (entry.path !== this.rootPath) {
            const child = nodes[entry.path];
            if (child?.type === entry.type) Object.assign(child, entry);
            else nodes[entry.path] = { ...entry, expanded: false };
          }
          return entry.path;
        });
        node.truncated = !!data.truncated;
      } catch (error) {
        node.error = String(error.message || error);
      } finally {
        node.loading = false;
      }
    },
    toggleDir(path) {
      const node = this.nodes[path];
      if (!node || node.loading) return;
      node.expanded = !!node.error || !node.expanded;
      if (node.expanded && (!node.children || node.error)) return this.browse(path);
    },
    async refresh() {
      if (!this.sessionId || !this.rootPath) return;
      const nodes = this.nodes;
      nodes[this.rootPath] ||= { type: 'dir', expanded: true };
      const dirs = Object.keys(nodes).filter(p => nodes[p].type === 'dir' && nodes[p].expanded);
      await Promise.all(dirs.map(p => this.browse(p)));
    },
    clickRow(row) {
      if (row.type === 'dir') { this.toggleDir(row.path); return; }
      if (row.type === 'error') { this.toggleDir(row.dirPath); return; }
      this.activePath = row.path;
      this.$emit('open-file', { path: row.path, name: row.name, size: row.size });
    },
    // fs.changed (any client saved a file): debounce-refresh loaded dirs so
    // rapid agent writes collapse into one browse round-trip.
    onFsChanged(path) {
      if (!path) return;
      if (this._fmRefreshTimer) clearTimeout(this._fmRefreshTimer);
      this._fmRefreshTimer = setTimeout(() => {
        this._fmRefreshTimer = null;
        this.refresh();
      }, 800);
    },
  },
  template: `
    <div class="fm-tree flex flex-col min-h-0 bg-white dark:bg-gray-800">
      <div class="flex items-center gap-1 px-2 h-8 flex-shrink-0">
        <button type="button" class="fm-icon-btn" @click="$emit('collapse')"
                :title="t('files.collapse')">
          <i data-lucide="chevron-down" class="w-3.5 h-3.5 text-gray-400 dark:text-gray-400"></i>
        </button>
        <i data-lucide="folder-tree" class="w-3.5 h-3.5 text-gray-400 dark:text-gray-400"></i>
        <span class="text-xs font-medium text-gray-600 dark:text-gray-300 truncate flex-1" :title="rootPath">
          {{ t('files.title') }}
        </span>
        <button type="button" class="fm-icon-btn" @click="refresh"
                :title="t('files.refresh')">
          <i data-lucide="refresh-cw" class="w-3 h-3 text-gray-400 dark:text-gray-400" :class="{ 'animate-spin': root?.loading }"></i>
        </button>
      </div>
      <div class="px-2 pb-1.5 flex-shrink-0">
        <div class="flex items-center gap-1.5 px-2 h-7 rounded-md bg-gray-100 dark:bg-gray-700/60 border border-gray-200 dark:border-gray-600 focus-within:border-primary transition-colors">
          <i data-lucide="search" class="w-3 h-3 text-gray-400 dark:text-gray-400 shrink-0"></i>
          <input v-model="search" type="text"
                 class="flex-1 min-w-0 bg-transparent text-xs outline-none text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500"
                 :placeholder="t('files.searchPlaceholder')">
        </div>
      </div>
      <div class="fm-tree-body scroll-thin flex-1 min-h-0 overflow-y-auto px-1 pb-2">
        <div v-if="!sessionId || !rootPath" class="p-4 text-center text-xs text-gray-400 dark:text-gray-400">
          {{ t('files.noSession') }}
        </div>
        <div v-else-if="root?.loading && !root.children" class="p-4 text-center">
          <i data-lucide="loader-circle" class="w-4 h-4 animate-spin mx-auto text-gray-300 dark:text-gray-600"></i>
        </div>
        <div v-else-if="root?.error" class="p-3 text-center">
          <p class="text-xs text-red-500 dark:text-red-400 mb-1 break-words">{{ root.error }}</p>
          <button type="button" class="text-xs text-primary hover:underline" @click="refresh">
            {{ t('files.retry') }}
          </button>
        </div>
        <div v-else>
          <p v-if="listing.truncated" class="px-2 py-1 text-xs text-sun-700 dark:text-sun-300">{{ t('files.partialDirectory') }}</p>
          <div v-if="!visibleRows.length" class="p-4 text-center text-xs text-gray-400 dark:text-gray-400">
            {{ search ? t('files.searchNoResult') : t('files.empty') }}
          </div>
          <button v-for="row in visibleRows" :key="row.path" type="button"
                  class="fm-row w-full flex items-center gap-1.5 h-6 rounded text-left pr-1"
                  :class="activePath === row.path
                    ? 'bg-primary/10 text-primary'
                    : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50'"
                  :style="{ paddingLeft: (6 + row.depth * 12) + 'px' }"
                  :title="row.type === 'error' ? row.name : row.path"
                  @click="clickRow(row)">
            <i v-if="row.type === 'dir'"
               :data-lucide="row.expanded ? 'chevron-down' : 'chevron-right'"
               class="w-3 h-3 shrink-0 text-gray-400 dark:text-gray-400"></i>
            <span v-else class="w-3 shrink-0"></span>
            <i v-if="row.type === 'dir'"
               :data-lucide="row.expanded ? 'folder-open' : 'folder'"
               class="w-3.5 h-3.5 shrink-0 text-sun-500/90"></i>
            <i v-else-if="row.type === 'error'" data-lucide="alert-circle"
               class="w-3.5 h-3.5 shrink-0 text-red-400"></i>
            <span v-else class="fm-badge shrink-0" :class="badge(row.name).cls">{{ badge(row.name).text }}</span>
            <span class="truncate flex-1 text-xs">{{ row.name }}</span>
            <i v-if="row.type === 'dir' && row.loading" data-lucide="loader-circle"
               class="w-3 h-3 animate-spin text-gray-300 dark:text-gray-600 shrink-0"></i>
            <span v-else-if="row.type === 'file' && row.size != null"
                  class="text-[10px] text-gray-400 dark:text-gray-400 shrink-0">{{ fmtSize(row.size) }}</span>
          </button>
        </div>
      </div>
    </div>
  `,
};

// ---------------------------------------------------------------------------
// FileViewerPane
// ---------------------------------------------------------------------------
const FileViewerPane = {
  name: 'FileViewerPane',
  props: {
    sessionId: { type: String, default: '' },
  },
  emits: ['close', 'has-edits'],
  data() {
    return {
      tabs: [],
      activePath: '',
      wrap: false,
      pendingClose: null,
    };
  },
  computed: {
    editedTab() { return this.tabs.find(tab => tab.dirty || tab.saving); },
    activeTab() {
      return this.tabs.find((x) => x.path === this.activePath) || null;
    },
    viewText() {
      const tab = this.activeTab;
      if (!tab) return '';
      return tab.editing ? tab.draft : (tab.content ?? '');
    },
    lineCount() {
      if (!this.activeTab || this.activeTab.content == null || this.activeTab.binary) return 0;
      return this.viewText.split('\n').length;
    },
    gutterHidden() {
      return this.lineCount === 0 || this.lineCount > 20000;
    },
    hlHtml() {
      const tab = this.activeTab;
      if (!tab || tab.content == null || tab.binary || tab.loading) return '';
      return fmHighlight(this.viewText, tab.lang);
    },
    rawSrc() {
      const tab = this.activeTab;
      if (!tab?.image) return '';
      return tab.attachment ? tab.path : (tab.objectUrl || '');
    },
  },
  watch: {
    sessionId() { this.clearTabs(); },
    editedTab(tab) {
      this.$emit('has-edits', !!tab);
      if (tab) window.addEventListener('beforeunload', this.preventUnload);
      else window.removeEventListener('beforeunload', this.preventUnload);
    },
  },
  beforeUnmount() {
    window.removeEventListener('beforeunload', this.preventUnload);
    this.clearTabs();
  },
  methods: {
    preventUnload(event) {
      event.preventDefault();
      event.returnValue = true;
    },
    badge: fmBadge,
    fmtSize: fmFormatBytes,
    clearTabs() {
      for (const tab of this.tabs) this.revokeUrl(tab);
      this.tabs = [];
      this.activePath = '';
      this.pendingClose = null;
    },
    revokeUrl(tab) {
      if (tab && tab.objectUrl) {
        URL.revokeObjectURL(tab.objectUrl);
        tab.objectUrl = '';
      }
    },
    openFile(file) {
      if (!file || !file.path) return;
      this.pendingClose = null;
      const existing = this.tabs.find((x) => x.path === file.path);
      if (existing) {
        this.activePath = file.path;
        if (existing.image && existing.error) this.load(existing);
        return;
      }
      const name = file.name || (file.attachment
        ? decodeURIComponent(file.path.split('/').pop())
        : String(file.path).split(/[\\/]/).pop());
      const tab = {
        path: file.path,
        name,
        lang: fmBadge(name).lang || '',
        attachment: !!file.attachment,
        content: null,
        draft: '',
        dirty: false,
        editing: false,
        loading: false,
        error: '',
        binary: false,
        truncated: false,
        stale: false,
        image: file.kind ? file.kind === 'image' : fmIsImage(name),
        size: file.size ?? null,
        mtime: null,
      };
      this.tabs.push(tab);
      // Mutate through the reactive proxy: edits on the raw object would
      // bypass Vue's triggers and leave the pane stuck on the loading state.
      const live = this.tabs[this.tabs.length - 1];
      this.activePath = live.path;
      this.load(live);
    },
    async load(tab) {
      if (!tab || tab.loading || tab.saving) return;
      tab.loading = true;
      tab.error = '';
      if (tab.attachment) {
        try {
          if (!tab.image) await this.loadAttachmentText(tab);
        } catch (e) {
          tab.error = String((e && e.message) || e);
        } finally {
          tab.loading = false;
        }
        return;
      }
      if (tab.image) {
        // <img src> cannot carry the Authorization header, so the bytes are
        // fetched (auth.js injects the bearer) and served via objectURL.
        try {
          const q = new URLSearchParams({ path: tab.path });
          if (this.sessionId) q.set('session_id', this.sessionId);
          const resp = await fetch(`/api/fs/raw?${q.toString()}`);
          if (!resp.ok) {
            const body = await resp.json().catch(() => null);
            throw new Error(body?.error?.message || `Read failed (HTTP ${resp.status})`);
          }
          const blob = await resp.blob();
          if (!this.tabs.includes(tab)) return;
          this.revokeUrl(tab);
          tab.objectUrl = URL.createObjectURL(blob);
          tab.size = blob.size;
          tab.binary = false;
        } catch (e) {
          tab.error = String((e && e.message) || e);
        } finally {
          tab.loading = false;
        }
        return;
      }
      try {
        const data = await window.BoarAiStore.api.fsRead(tab.path, this.sessionId);
        if (data && data.binary) {
          tab.binary = true;
          tab.content = null;
        } else {
          tab.binary = false;
          tab.content = data?.content || '';
          tab.draft = tab.content;
          tab.truncated = !!(data && data.truncated);
          if (data && data.size != null) tab.size = data.size;
          if (data && data.mtime != null) tab.mtime = data.mtime;
        }
        tab.stale = false;
        tab.dirty = false;
      } catch (e) {
        tab.error = String((e && e.message) || e);
      } finally {
        tab.loading = false;
      }
    },
    async loadAttachmentText(tab) {
      const limit = 256 * 1024;
      const response = await fetch(tab.path, { headers: { Range: 'bytes=0-' + (limit - 1) } });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error?.message || 'HTTP ' + response.status);
      }
      const range = response.headers.get('Content-Range');
      tab.size = Number(range?.split('/').pop() || response.headers.get('Content-Length')) || tab.size;
      if (response.status !== 206 && (tab.size == null || tab.size > limit)) {
        await response.body?.cancel();
        tab.binary = true;
        return;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      tab.truncated = tab.size > bytes.length;
      try {
        if (bytes.includes(0)) {
          tab.binary = true;
          return;
        }
        tab.content = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: tab.truncated });
        tab.binary = false;
      } catch (_) {
        tab.binary = true;
      }
    },
    canEdit(tab) {
      return !!tab && !tab.attachment && tab.content != null && !tab.binary && !tab.truncated && !tab.loading;
    },
    toggleEdit() {
      const tab = this.activeTab;
      if (!this.canEdit(tab)) return;
      tab.editing = !tab.editing;
      if (tab.editing) {
        this.$nextTick(() => {
          const el = this.$refs.editor;
          if (el) el.focus();
        });
      }
    },
    onDraftInput() {
      const tab = this.activeTab;
      if (tab) tab.dirty = tab.draft !== tab.content;
    },
    async saveTab(tab) {
      if (!tab?.dirty || tab.saving || !this.canEdit(tab)) return;
      // Client-side pre-check mirrors the server cap (768 KiB) so oversized
      // drafts fail fast with a friendly toast instead of an HTTP 400.
      const bytes = new TextEncoder().encode(tab.draft).length;
      if (bytes > 768 * 1024) {
        window.BoarAiStore.actions.error(this.t('files.tooLargeToSave'));
        return;
      }
      const sent = tab.draft;
      tab.saving = true;
      try {
        const data = await window.BoarAiStore.api.fsWrite(tab.path, sent, this.sessionId, tab.mtime);
        if (!this.tabs.includes(tab)) return;
        tab.content = sent;
        tab.dirty = tab.draft !== sent;
        tab.stale = false;
        if (data && data.size != null) tab.size = data.size;
        if (data && data.mtime != null) tab.mtime = data.mtime;
        if (!tab.dirty) {
          window.BoarAiStore.actions.success(this.t('files.saved'));
          if (this.pendingClose === tab.path) this.closeTab(tab);
        }
      } catch (e) {
        if (e && e.status === 409) {
          // Optimistic lock tripped: the file moved on disk since load.
          tab.stale = true;
          return;
        }
        window.BoarAiStore.actions.error(
          this.t('files.saveFailed') + ' · ' + String(e.message || e));
      } finally {
        tab.saving = false;
      }
    },
    // fs.changed from any client: flag the tab stale when the mtime moved.
    onFsChanged(path, mtime) {
      if (!path) return;
      const tab = this.tabs.find((x) => x.path === path);
      if (!tab) return;
      if (mtime != null && tab.mtime != null && String(mtime) !== String(tab.mtime)) {
        tab.stale = true;
      }
    },
    async reloadTab(tab) {
      if (!tab || tab.saving) return;
      if (tab.dirty && !await window.BoarAiStore.actions.confirm({
        title: this.t('files.unsaved'), message: this.t('files.reloadDiscard'),
        confirmText: this.t('files.reload'), cancelText: this.t('files.keepOpen'), type: 'danger',
      })) return;
      if (!this.tabs.includes(tab) || tab.saving) return;
      return this.load(tab);
    },
    keepMine(tab) {
      if (!tab) return;
      // Keep the draft; the next save trips the 409 lock again if the disk
      // copy still differs.
      tab.stale = false;
    },
    discard(tab) {
      if (!tab || tab.saving) return;
      tab.draft = tab.content ?? '';
      tab.dirty = false;
      tab.editing = false;
    },
    requestClose(tab) {
      if (!tab) return;
      if (tab.dirty || tab.saving) {
        this.activePath = tab.path;
        this.pendingClose = tab.path;
        return;
      }
      this.closeTab(tab);
    },
    closeTab(tab) {
      const idx = this.tabs.indexOf(tab);
      if (idx < 0) return;
      this.revokeUrl(tab);
      this.tabs.splice(idx, 1);
      if (this.pendingClose === tab.path) this.pendingClose = null;
      if (this.activePath === tab.path) {
        const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
        this.activePath = next ? next.path : '';
      }
    },
    discardAndClose(path) {
      const tab = this.tabs.find((x) => x.path === path);
      if (!tab) { this.pendingClose = null; return; }
      if (tab.saving) return;
      this.discard(tab);
      this.closeTab(tab);
    },
    async copyActive() {
      const tab = this.activeTab;
      if (!tab || tab.content == null) return;
      try {
        await navigator.clipboard.writeText(tab.editing ? tab.draft : tab.content);
        window.BoarAiStore.actions.success(this.t('common.copied'));
      } catch (e) {
        window.BoarAiStore.actions.error(String((e && e.message) || e));
      }
    },
    syncGutter() {
      const editor = this.$refs.editor;
      const gutter = this.$refs.editGutter;
      if (editor && gutter) gutter.scrollTop = editor.scrollTop;
    },
  },
  template: `
    <div class="fm-viewer flex flex-col min-w-0 bg-white dark:bg-gray-800">
      <!-- Tab strip + pane actions -->
      <div class="flex items-stretch h-9 flex-shrink-0 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40">
        <div class="fm-tabs flex-1 min-w-0 flex items-stretch overflow-x-auto">
          <div v-for="tab in tabs" :key="tab.path"
               class="fm-tab group flex items-center gap-1.5 px-2.5 h-full text-xs border-r border-gray-200 dark:border-gray-700 cursor-pointer select-none shrink-0"
               :class="tab.path === activePath
                 ? 'bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100'
                 : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700/40'"
               :title="tab.path"
               @click="activePath = tab.path; pendingClose = null">
            <span class="fm-badge shrink-0" :class="badge(tab.name).cls">{{ badge(tab.name).text }}</span>
            <span class="truncate max-w-[120px]">{{ tab.name }}</span>
            <span v-if="tab.dirty" class="w-1.5 h-1.5 rounded-full bg-sun-500 shrink-0"></span>
            <i v-if="tab.stale" data-lucide="alert-triangle"
               class="w-3 h-3 text-sun-500 shrink-0"
               :title="t('files.diskChanged')"></i>
            <button type="button" class="fm-tab-close shrink-0"
                    :title="t('files.closeTab')"
                    @click.stop="requestClose(tab)">
              <i data-lucide="x" class="w-3 h-3"></i>
            </button>
          </div>
          <div v-if="!tabs.length" class="px-3 flex items-center text-xs text-gray-400 dark:text-gray-400">
            {{ t('files.viewerEmpty') }}
          </div>
        </div>
        <div class="flex items-center gap-0.5 px-1.5 flex-shrink-0 border-l border-gray-200 dark:border-gray-700">
          <a v-if="activeTab?.attachment" :href="activeTab.path" :download="activeTab.name"
             class="fm-icon-btn" :title="t('files.downloadAttachment')" :aria-label="t('files.downloadAttachment')">
            <i data-lucide="download" class="w-3.5 h-3.5"></i>
          </a>
          <button v-if="activeTab && activeTab.content != null && !activeTab.binary" type="button"
                  class="fm-icon-btn" :title="t('files.wrap')"
                  :class="{ 'text-primary': wrap }" @click="wrap = !wrap">
            <i data-lucide="wrap-text" class="w-3.5 h-3.5" :class="wrap ? 'text-primary' : 'text-gray-400 dark:text-gray-400'"></i>
          </button>
          <button v-if="activeTab && activeTab.content != null && !activeTab.binary" type="button"
                  class="fm-icon-btn" :title="t('files.copy')" @click="copyActive">
            <i data-lucide="copy" class="w-3.5 h-3.5 text-gray-400 dark:text-gray-400"></i>
          </button>
          <button v-if="canEdit(activeTab)" type="button" class="fm-icon-btn"
                  :title="activeTab.editing ? t('files.viewMode') : t('files.edit')"
                  @click="toggleEdit">
            <i :data-lucide="activeTab.editing ? 'eye' : 'pencil'" class="w-3.5 h-3.5"
               :class="activeTab.editing ? 'text-primary' : 'text-gray-400 dark:text-gray-400'"></i>
          </button>
          <button v-if="activeTab && activeTab.editing && activeTab.dirty" :disabled="activeTab.saving" type="button"
                  class="fm-icon-btn" :title="t('files.save') + ' (Ctrl+S)'" @click="saveTab(activeTab)">
            <i data-lucide="save" class="w-3.5 h-3.5 text-primary"></i>
          </button>
          <button v-if="activeTab && activeTab.editing && activeTab.dirty" :disabled="activeTab.saving" type="button"
                  class="fm-icon-btn" :title="t('files.discard')" @click="discard(activeTab)">
            <i data-lucide="undo-2" class="w-3.5 h-3.5 text-gray-400 dark:text-gray-400"></i>
          </button>
          <button type="button" class="fm-icon-btn" :title="t('files.closePane')" @click="$emit('close')">
            <i data-lucide="panel-left-close" class="w-3.5 h-3.5 text-gray-400 dark:text-gray-400"></i>
          </button>
        </div>
      </div>

      <!-- Unsaved-changes banner (dirty tab close guard) -->
      <div v-if="pendingClose"
           class="flex items-center gap-2 px-3 py-1.5 text-xs bg-sun-50 dark:bg-sun-900/30 text-sun-700 dark:text-sun-300 border-b border-sun-200 dark:border-sun-800 flex-shrink-0">
        <i data-lucide="alert-triangle" class="w-3.5 h-3.5 shrink-0"></i>
        <span class="flex-1 truncate">{{ t('files.unsaved') }}</span>
        <button type="button" class="px-2 py-0.5 rounded bg-primary text-white hover:bg-primary-dark transition-colors"
                :disabled="activeTab?.saving" @click="saveTab(tabs.find(x => x.path === pendingClose))">
          {{ t('files.save') }}
        </button>
        <button type="button" class="px-2 py-0.5 rounded bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-500 transition-colors"
                :disabled="activeTab?.saving" @click="discardAndClose(pendingClose)">
          {{ t('files.discard') }}
        </button>
        <button type="button" class="px-2 py-0.5 rounded hover:bg-sun-100 dark:hover:bg-sun-900/50 transition-colors"
                @click="pendingClose = null">
          {{ t('files.keepOpen') }}
        </button>
      </div>

      <!-- Disk-changed banner (fs.changed mtime drift or a 409 save) -->
      <div v-if="activeTab && activeTab.stale"
           class="flex items-center gap-2 px-3 py-1.5 text-xs bg-sun-50 dark:bg-sun-900/30 text-sun-700 dark:text-sun-300 border-b border-sun-200 dark:border-sun-800 flex-shrink-0">
        <i data-lucide="alert-triangle" class="w-3.5 h-3.5 shrink-0"></i>
        <span class="flex-1 truncate">{{ t('files.diskChanged') }}</span>
        <button type="button" class="px-2 py-0.5 rounded bg-primary text-white hover:bg-primary-dark transition-colors"
                @click="reloadTab(activeTab)">
          {{ t('files.reload') }}
        </button>
        <button type="button" class="px-2 py-0.5 rounded bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-500 transition-colors"
                @click="keepMine(activeTab)">
          {{ t('files.keepMine') }}
        </button>
      </div>

      <!-- Body -->
      <div v-if="!activeTab" class="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-gray-400 dark:text-gray-400">
        <i data-lucide="file-code-2" class="w-8 h-8 opacity-60"></i>
        <p class="text-xs">{{ t('files.viewerEmptyHint') }}</p>
      </div>
      <div v-else-if="activeTab.loading" class="flex-1 min-h-0 flex items-center justify-center">
        <i data-lucide="loader-circle" class="w-5 h-5 animate-spin text-gray-300 dark:text-gray-600"></i>
      </div>
      <div v-else-if="activeTab.error" class="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
        <i data-lucide="file-x-2" class="w-6 h-6 text-red-400"></i>
        <p class="text-xs text-red-500 dark:text-red-400 break-words">{{ activeTab.error }}</p>
        <button type="button" class="text-xs text-primary hover:underline" @click="load(activeTab)">
          {{ t('files.retry') }}
        </button>
      </div>
      <!-- Inline image preview -->
      <div v-else-if="activeTab.image"
           class="flex-1 min-h-0 flex items-center justify-center p-4 overflow-auto fm-img-wrap">
        <img :src="rawSrc" class="max-w-full max-h-full object-contain rounded shadow-sm"
             :alt="activeTab.name" @error="activeTab.error = activeTab.error || 'Image load failed'">
      </div>
      <div v-else-if="activeTab.binary" class="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-gray-400 dark:text-gray-400">
        <i data-lucide="file-cog" class="w-8 h-8 opacity-60"></i>
        <p class="text-xs">{{ t('files.binary') }}</p>
        <p class="text-[11px] opacity-80">{{ t('files.binaryHint') }}</p>
      </div>
      <template v-else>
        <div v-if="activeTab.truncated"
             class="px-3 py-1.5 text-xs bg-gray-100 dark:bg-gray-700/50 text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
          {{ t('files.tooLarge') }}
        </div>
        <!-- View mode: single scroll container, sticky gutter -->
        <div v-if="!activeTab.editing" class="flex-1 min-h-0 overflow-auto scroll-thin">
          <div class="flex items-stretch w-max min-w-full">
            <div v-if="!gutterHidden" class="fm-gutter" aria-hidden="true">
              <div v-for="n in lineCount" :key="n" class="fm-ln">{{ n }}</div>
            </div>
            <pre class="fm-code flex-1" :class="{ 'fm-wrap': wrap }" v-html="hlHtml"></pre>
          </div>
        </div>
        <!-- Edit mode: textarea + scroll-synced gutter -->
        <div v-else class="flex-1 min-h-0 flex items-stretch overflow-hidden">
          <div v-if="!gutterHidden" ref="editGutter" class="fm-gutter fm-gutter-edit" aria-hidden="true">
            <div v-for="n in lineCount" :key="n" class="fm-ln">{{ n }}</div>
          </div>
          <textarea ref="editor" v-model="activeTab.draft" :key="wrap ? 'w' : 'n'"
                    class="fm-editor flex-1 min-w-0" :class="{ 'fm-wrap': wrap }"
                    :wrap="wrap ? 'soft' : 'off'" spellcheck="false"
                    @input="onDraftInput" @scroll="syncGutter"
                    @keydown.ctrl.s.prevent="saveTab(activeTab)"
                    @keydown.meta.s.prevent="saveTab(activeTab)"></textarea>
        </div>
      </template>

      <!-- Status bar -->
      <div class="fm-status flex items-center gap-3 px-3 h-6 flex-shrink-0 border-t border-gray-200 dark:border-gray-700 text-[11px] text-gray-400 dark:text-gray-400">
        <span v-if="activeTab && lineCount">{{ lineCount }} {{ t('files.lines') }}</span>
        <span v-if="activeTab && activeTab.size != null">{{ fmtSize(activeTab.size) }}</span>
        <span v-if="activeTab">{{ activeTab.image ? t('files.image') : (activeTab.lang || t('files.text')) }}</span>
        <span v-if="activeTab && activeTab.dirty" class="text-sun-500 dark:text-sun-400">{{ t('files.unsaved') }}</span>
        <span class="flex-1"></span>
        <span v-if="activeTab" class="truncate max-w-[45%]" :title="activeTab.path">{{ activeTab.path }}</span>
      </div>
    </div>
  `,
};
