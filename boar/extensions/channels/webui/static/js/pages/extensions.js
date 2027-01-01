/**
 * Extensions Page Component
 * 
 * Extensions management view with secondary navigation.
 * Uses TailwindCSS for styling.
 * Supports internationalization (i18n).
 * Uses Lucide Icons for all icons.
 * Integrates with BoarAiStore for state management.
 */

const extensionIcons = {
  adapters: 'message-square', tools: 'wrench', plugins: 'puzzle', skills: 'sparkles', mcp: 'git-branch',
};
const extensionGroups = {
  channel: 'adapters', tool: 'tools', plugin: 'plugins', skill: 'skills', mcp: 'mcp',
};

function extensionState(ext) {
  if (ext.status === 'failed' || ext.deps?.status === 'failed') return 'attention';
  if (ext.status === 'installing') return 'installing';
  return ext.enabled ? 'active' : 'disabled';
}

const ExtensionsPage = {
  name: 'ExtensionsPage',
  
  template: `
    <div class="page-shell ext-page animate-fade-in" :aria-busy="extensionsLoading">
      <div class="ext-toolbar">
        <h1>{{ t('extensions.extensionManager') }}</h1>
        <button v-if="attentionCount" class="ext-attention" :aria-pressed="statusFilter === 'attention'"
                @click="showAttention">
          <i data-lucide="alert-circle" aria-hidden="true"></i>
          {{ t('extensions.attention') }} {{ attentionCount }}
        </button>
        <label class="ext-search">
          <i data-lucide="search" aria-hidden="true"></i>
          <input v-model="query" type="search" :placeholder="t('extensions.search')"
                 :aria-label="t('extensions.search')" @keydown.esc="query = ''">
        </label>
        <select v-model="statusFilter" :aria-label="t('extensions.allStates')">
          <option value="all">{{ t('extensions.allStates') }}</option>
          <option value="active">{{ t('extensions.active') }}</option>
          <option value="disabled">{{ t('extensions.disabled') }}</option>
          <option value="installing">{{ t('extensions.depsInstalling') }}</option>
          <option value="attention">{{ t('extensions.attention') }}</option>
        </select>
        <button class="ext-refresh" :disabled="extensionsLoading" @click="loadExtensions"
                :title="t('common.refresh')" :aria-label="t('common.refresh')">
          <i data-lucide="refresh-cw" aria-hidden="true"></i>
        </button>
      </div>
      <div v-tab-strip class="ext-tabs ui-strip" role="group" :aria-label="t('extensions.extensionManager')">
        <button v-for="tab in [{id:'all', label:t('extensions.all'), count:totalCount}, ...tabs]"
                :key="tab.id" :aria-pressed="activeTab === tab.id" @click="activeTab = tab.id">
          {{ tab.label }} <span>{{ tab.count }}</span>
        </button>
      </div>
      <div v-if="extensionsLoading && !totalCount" class="ext-grid" role="status" :aria-label="t('common.loading')">
        <div v-for="n in 6" :key="n" class="ext-skeleton" aria-hidden="true"><b></b><span></span></div>
      </div>
      <div v-else :key="activeTab">
        <router-link v-if="activeTab === 'skills'" to="/settings?tab=learning" class="inline-block text-sm text-primary mb-3 hover:underline">{{ t('settings.learning') }} →</router-link>
        <div v-if="!activeExtensions.length" class="ext-empty" role="status">
          <empty-state-component :icon="filtered ? 'search' : activeIcon"
            :title="t(filtered ? 'extensions.noMatches' : 'extensions.noExtensions')"
            :description="t(filtered ? 'extensions.tryAgain' : totalCount ? 'extensions.noExtensionsDesc' : 'interface.installHelp')">
          </empty-state-component>
          <button v-if="!filtered && activeTab !== 'all'" @click="resetFilters">{{ t('extensions.all') }}</button>
          <button v-if="filtered" @click="resetFilters">{{ t('extensions.reset') }}</button>
        </div>

        <!-- Extension Cards -->
        <div v-else class="ext-grid">
          <article v-for="ext in activeExtensions" :key="ext._group + ':' + ext.id + ':' + (ext.status || 'loaded')"
                   class="ext-card" :data-state="cardState(ext)">
            <header class="ext-head">
              <div class="ext-icon" :data-tone="cardTone(ext)" aria-hidden="true"><i :data-lucide="cardIcon(ext)"></i></div>
              <div class="ext-identity">
                <h3 :title="ext.name || ext.id">{{ ext.name || ext.id }}</h3>
                <div class="ext-meta">
                  <span v-if="activeTab === 'all'">{{ t('extensions.' + ext._group) }}</span>
                  <span v-if="ext.version">v{{ ext.version }}</span>
                  <span v-if="ext.source">{{ sourceLabel(ext.source) }}</span>
                  <span v-if="ext.trusted && ext.source !== 'system'" :title="t('extensions.trustedHint')">{{ t('extensions.trustedBadge') }}</span>
                  <span v-if="ext.supports_notifications" :title="t('taskNotice.title')" :aria-label="t('taskNotice.title')">
                    <i data-lucide="send" class="w-3.5 h-3.5"></i>
                  </span>
                </div>
              </div>
              <div class="ext-state-group">
                <toggle-switch v-if="ext.status !== 'failed' && ext.status !== 'installing'"
                               :model-value="ext.enabled" size="lg" :aria-label="ext.name || ext.id"
                               @update:model-value="toggleExtension(ext._group, ext.id, $event)"></toggle-switch>
                <span class="ext-status">{{ cardStatusLabel(ext) }}</span>
              </div>
            </header>
            <div v-if="cardState(ext) === 'failed'" class="ext-issue">
              <p>{{ ext.hint || ext.error || ext.deps?.last_error || cardStatusLabel(ext) }}</p>
              <details>
                <summary>{{ t('extensions.errorDetails') }}</summary>
                <pre>{{ errorDetails(ext) }}</pre>
              </details>
            </div>
            <div v-else-if="ext.status === 'installing'" class="ext-install">
              <p>{{ t('depsPanel.packages', { list: (ext.deps?.packages || []).join(', ') }) }}</p>
              <progress :aria-label="t('extensions.depsInstalling')"></progress>
              <small :title="ext.deps?.last_line">{{ ext.deps?.last_line || t('extensions.depsInstallingAuto') }}</small>
            </div>
            <p v-else-if="ext.description" class="ext-description" :title="ext.description">{{ ext.description }}</p>
            <button v-if="hasContributions(ext)" class="ext-capabilities" aria-haspopup="dialog"
                    :aria-label="(ext.name || ext.id) + ' · ' + capabilitySummary(ext)"
                    @click="capabilityExt = ext">
              {{ capabilitySummary(ext) }} <i data-lucide="chevron-right" aria-hidden="true"></i>
            </button>
            <footer class="ext-footer">
              <div v-if="ext.status !== 'installing'" class="ext-actions">
                <button v-if="ext.status === 'failed' && ext.failure_code === 'gate.inprocess_untrusted'"
                        class="ext-action is-primary" @click="trustExtension(ext._group, ext.id)">
                  {{ t('extensions.trustAndLoad') }}
                </button>
                <button v-else-if="ext.status === 'failed'" class="ext-action is-primary"
                        @click="toggleExtension(ext._group, ext.id, true)">{{ t('extensions.retryLoad') }}</button>
                <button v-else-if="ext.has_settings" class="ext-action" @click="openSettings(ext)">
                  <i data-lucide="settings" class="w-4 h-4"></i>{{ t('extensions.settings') }}
                </button>
                <details v-if="ext.status === 'failed' || ext.source !== 'system'" class="ext-more"
                         @keydown.esc.stop.prevent="closeCardMenu($event, true)"
                         @focusout="closeCardMenu($event)" @toggle="focusCardMenu($event)">
                  <summary :aria-label="t('extensions.moreActions') + ' · ' + (ext.name || ext.id)"
                           :title="t('extensions.moreActions')"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="currentColor"><circle cx="3" cy="9" r="1.5"/><circle cx="9" cy="9" r="1.5"/><circle cx="15" cy="9" r="1.5"/></svg></summary>
                  <div class="ext-popover" @mousedown.prevent @click="closeCardMenu($event, true)">
                    <template v-if="ext.status === 'failed'">
                      <button v-if="ext.failure_code === 'gate.inprocess_untrusted'"
                              @click="toggleExtension(ext._group, ext.id, true)">{{ t('extensions.retryLoad') }}</button>
                      <button @click="openSettings(ext)">{{ t('extensions.settings') }}</button>
                      <button class="is-danger" @click="stopFailedRetries(ext._group, ext.id)">{{ t('extensions.stopRetries') }}</button>
                    </template>
                    <template v-else>
                      <button v-if="ext.trusted" @click="untrustExtension(ext._group, ext.id)">{{ t('extensions.revokeTrust') }}</button>
                      <button class="is-danger" @click="uninstallExtension(ext._group, ext.id)">{{ t('extensions.uninstall') }}</button>
                    </template>
                  </div>
                </details>
              </div>
            </footer>
          </article>
        </div>
      </div>

      <base-modal :model-value="!!capabilityExt" @close="capabilityExt = null"
                  :title="capabilityExt && (capabilityExt.name || capabilityExt.id)" icon="layers"
                  body-class="ext-cap-body" max-h-class="ext-cap-panel">
        <div v-if="capabilityExt" class="ext-cap-list">
          <section v-for="group in contributionBadges(capabilityExt)" :key="group.label">
            <h4>{{ group.label }}</h4>
            <ul>
              <li v-for="(item, index) in group.items" :key="index">
                <span v-if="item.method" :data-method="item.method">{{ item.method }}</span>
                <code>{{ item.text }}</code>
              </li>
            </ul>
          </section>
        </div>
      </base-modal>

      <!-- Settings dialog: a custom iframe panel + declared action buttons -->
      <extension-settings-modal v-model="settingsOpen"
                                :extension-id="settingsId"
                                :extension-name="settingsName"></extension-settings-modal>
    </div>
  `,

  components: {
    // Registered locally so app.js needs no change; index.html loads the
    // component script before the pages.
    'extension-settings-modal': window.ExtensionSettingsModal,
  },

  data() {
    return {
      activeTab: 'all',
      query: '',
      statusFilter: 'all',
      capabilityExt: null,
      settingsOpen: false,
      settingsId: '',
      settingsName: ''
    };
  },

  computed: {
    extensionsLoading() {
      return window.BoarAiStore ? window.BoarAiStore.state.extensionsLoading : false;
    },

    extensions() {
      return window.BoarAiStore ? window.BoarAiStore.state.extensions : { adapters: [], tools: [], plugins: [], skills: [], mcp: [], failed: [] };
    },

    // The global install panel and the cards share live progress.
    installing() {
      return window.BoarAiStore ? window.BoarAiStore.state.depsInstalls : [];
    },

    // Group each source once per update. Installation logs stay reactive
    // through ext.deps, without a linear lookup per field in each card.
    groupedExtensions() {
      const groups = Object.fromEntries(Object.keys(extensionIcons)
        .map(id => [id, (this.extensions[id] || []).map(ext => ({ ...ext, _group: id }))]));
      for (const deps of this.installing || []) {
        const id = extensionGroups[deps.extension_type] || 'plugins';
        groups[id].push({
          _group: id, id: deps.name, name: deps.name, description: deps.description || '',
          version: deps.version || '', source: deps.source || '', status: 'installing', deps,
          enabled: false, contributes: {},
        });
      }
      for (const item of this.extensions.failed || []) {
        const id = extensionGroups[item.extension_type] || 'plugins';
        groups[id].push({
          _group: id, id: item.name, name: item.name, description: item.description || '',
          version: item.version || '', source: item.source || 'user', status: 'failed',
          enabled: false, error: item.error || '', hint: item.hint || '',
          failure_code: item.code || '', attempts: item.attempts || 0,
          trusted: !!item.trusted, contributes: {},
        });
      }
      return groups;
    },
    totalCount() {
      return this.tabs.reduce((sum, tab) => sum + tab.count, 0);
    },
    attentionCount() {
      return Object.values(this.groupedExtensions).flat().filter(ext => extensionState(ext) === 'attention').length;
    },
    filtered() {
      return Boolean(this.query.trim()) || this.statusFilter !== 'all';
    },
    tabs() {
      return Object.entries(this.groupedExtensions).map(([id, rows]) => ({
        id, label: this.t('extensions.' + id), count: rows.length,
      }));
    },
    activeExtensions() {
      const rows = this.activeTab === 'all'
        ? Object.values(this.groupedExtensions).flat()
        : this.groupedExtensions[this.activeTab];
      const needle = this.query?.trim().toLowerCase();
      const issues = [], others = [];
      for (const ext of rows) {
        const state = extensionState(ext);
        if (this.statusFilter && this.statusFilter !== 'all' && state !== this.statusFilter) continue;
        if (needle && ![ext.name, ext.id, ext.description, ext.author]
          .some(value => String(value || '').toLowerCase().includes(needle))) continue;
        (state === 'attention' ? issues : others).push(ext);
      }
      return issues.concat(others);
    },
    activeIcon() { return extensionIcons[this.activeTab] || 'puzzle'; },
  },

  mounted() {
    this.loadExtensions();
  },

  // Icons hydrate automatically via app.js MutationObserver.

  methods: {
    resetFilters() {
      this.query = '';
      this.statusFilter = 'all';
      this.activeTab = 'all';
    },
    showAttention() {
      const clear = this.statusFilter === 'attention' && this.activeTab === 'all' && !this.query;
      this.resetFilters();
      if (!clear) this.statusFilter = 'attention';
    },
    async loadExtensions() {
      if (window.BoarAiStore) {
        await window.BoarAiStore.actions.loadExtensions();
      }
    },

    // The dialog fetches the descriptor itself (GET /api/extensions/{id}), so
    // this only has to say which extension to show.
    openSettings(ext) {
      this.settingsId = ext.id;
      this.settingsName = ext.name || ext.id;
      this.settingsOpen = true;
    },
    
    async stopFailedRetries(type, id) {
      if (!window.BoarAiStore) return;
      const confirmed = await window.BoarAiStore.actions.confirm({
        title: this.t('extensions.stopRetriesConfirmTitle'),
        message: this.t('extensions.stopRetriesConfirmMessage'),
        confirmText: this.t('extensions.stopRetries'),
        cancelText: this.t('common.cancel'),
        type: 'danger'
      });
      if (!confirmed) return;
      // Disable persists (state.json) → hot discovery skips it → retries stop.
      await window.BoarAiStore.actions.toggleExtension(type, id, false);
    },

    async trustExtension(type, id) {
      if (!window.BoarAiStore) return;
      const confirmed = await window.BoarAiStore.actions.confirm({
        title: this.t('extensions.trustConfirmTitle'),
        message: this.t('extensions.trustConfirmMessage'),
        confirmText: this.t('extensions.trustAndLoad'),
        cancelText: this.t('common.cancel'),
        type: 'warning'
      });
      if (!confirmed) return;
      // Per-extension operator grant: persisted in state.json, audited
      // server-side at WARNING, revocable from the loaded card.
      await window.BoarAiStore.actions.trustExtension(id);
    },

    async untrustExtension(type, id) {
      if (!window.BoarAiStore) return;
      const confirmed = await window.BoarAiStore.actions.confirm({
        title: this.t('extensions.revokeConfirmTitle'),
        message: this.t('extensions.revokeConfirmMessage'),
        confirmText: this.t('extensions.revokeTrust'),
        cancelText: this.t('common.cancel'),
        type: 'danger'
      });
      if (!confirmed) return;
      await window.BoarAiStore.actions.untrustExtension(id);
    },
    
    cardState(ext) {
      const state = extensionState(ext);
      return state === 'attention' ? 'failed' : state === 'active' ? 'enabled' : state;
    },

    cardStatusLabel(ext) {
      if (ext.status === 'installing') {
        return this.t(ext.deps?.status === 'failed' ? 'extensions.depsFailed' : 'extensions.depsInstalling');
      }
      if (ext.status === 'failed') return this.t('extensions.loadFailed');
      return this.t(ext.enabled ? 'extensions.active' : 'extensions.disabled');
    },

    cardIcon(ext) {
      const icons = {
        webui: 'monitor', browser_tools: 'globe', browser_runtime: 'layers',
        file_tools: 'folder-open', memory_tools: 'brain', shell_tools: 'terminal',
        skill_tools: 'sparkles', task_tools: 'list-checks', web_tools: 'search',
        telegram: 'send', wechat: 'message-square', email: 'inbox',
      };
      const id = String(ext.id || '').toLowerCase();
      return Object.hasOwn(icons, id) ? icons[id] : extensionIcons[ext._group] || 'puzzle';
    },

    cardTone(ext) {
      let hash = 0;
      for (const char of String(ext.id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      return hash % 6;
    },

    sourceLabel(source) {
      if (source === 'system') return this.t('extensions.sourceSystem');
      if (source === 'agent' || source === 'local') return this.t('extensions.sourceLocal');
      return source === 'user' ? this.t('extensions.sourceUser') : source;
    },

    capabilitySummary(ext) {
      const badges = this.contributionBadges(ext);
      const visible = badges.slice(0, 2).map(item => item.label).join(' · ');
      return badges.length > 2 ? visible + '  +' + (badges.length - 2) : visible;
    },

    errorDetails(ext) {
      const attempts = ext.attempts || ext.deps?.attempts || 0;
      return [
        ext.failure_code, ext.error || ext.deps?.last_error, ext.hint,
        ext.deps?.packages?.join(', '),
        attempts && this.t('extensions.retryCount', { count: attempts }),
      ].filter(Boolean).join('\n') || this.cardStatusLabel(ext);
    },

    focusCardMenu(event) {
      const menu = event.currentTarget;
      if (menu.open && !menu.contains(document.activeElement)) menu.querySelector('summary').focus();
    },

    closeCardMenu(event, restoreFocus = false) {
      const menu = event.currentTarget.closest('details');
      if (!restoreFocus && menu.contains(event.relatedTarget)) return;
      menu.open = false;
      if (restoreFocus) menu.querySelector('summary').focus();
    },

    hasContributions(ext) {
      return !!(ext.contributes && (ext.contributes.tools?.length || ext.contributes.routes?.length || ext.contributes.hooks?.length || ext.contributes.hook_points?.length || ext.contributes.services?.length));
    },

    // Preserve individual declarations, including names that contain commas.
    contributionBadges(ext) {
      const c = ext.contributes || {};
      const badges = [];
      const add = (i18nKey, items) => {
        if (!items?.length) return;
        badges.push({
          label: `${this.t(i18nKey)} ${items.length}`,
          items: items.map(item => {
            const text = Array.isArray(item) ? item.join(' / ') : String(item);
            const route = items === c.routes && /^([A-Z]+|\*)\s+(.+)$/.exec(text);
            return route ? { method: route[1], text: route[2] } : { text };
          }),
        });
      };
      add('extensions.contributesTools', c.tools);
      add('extensions.contributesRoutes', c.routes);
      add('extensions.contributesHooks', c.hooks);
      add('extensions.contributesHookPoints', c.hook_points);
      add('extensions.contributesServices', c.services);
      return badges;
    },

    async toggleExtension(type, id, enabled) {
      if (window.BoarAiStore) {
        await window.BoarAiStore.actions.toggleExtension(type, id, enabled);
      }
    },
    
    async uninstallExtension(type, id) {
      if (window.BoarAiStore) {
        const confirmed = await window.BoarAiStore.actions.confirm({
          title: this.t('extensions.uninstallConfirmTitle'),
          message: this.t('extensions.uninstallConfirmMessage'),
          confirmText: this.t('extensions.uninstall'),
          cancelText: this.t('common.cancel'),
          type: 'danger'
        });
        
        if (confirmed) {
          const result = await window.BoarAiStore.actions.uninstallExtension(type, id);
          if (result) {
            window.BoarAiStore.actions.success(this.t('extensions.uninstallSuccess'));
            await this.loadExtensions();
          }
        }
      }
    }
  }
};

// Exposed for app.js lazyPage(): a classic script's top-level `const` is
// module-scoped to the script and never becomes a window property.
window.ExtensionsPage = ExtensionsPage;
