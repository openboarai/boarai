/**
 * Dependency Install Panel Component
 *
 * Global floating panel showing live background pip installs for extensions
 * (extension.deps_* events + GET /api/extensions `deps_installing`).
 * Visible only while at least one install is in flight or awaiting its
 * backoff retry; entries vanish once the install succeeds and the extension
 * hot-loads, so a healthy server shows nothing at all.
 */

const DepsInstallPanelComponent = {
  name: 'DepsInstallPanelComponent',

  template: `
    <transition name="deps-panel">
      <div v-if="installs.length"
           class="fixed bottom-12 right-4 z-[1040] w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg overflow-hidden">
        <div class="flex items-center gap-2 px-3 py-2 border-b border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60">
          <i data-lucide="loader-circle" class="w-4 h-4 text-primary animate-spin"></i>
          <span class="text-xs font-semibold text-gray-700 dark:text-gray-200 flex-1 truncate">
            {{ t('depsPanel.title') }}
          </span>
          <button @click="collapsed = !collapsed"
                  class="p-1 rounded-md text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-200/60 dark:hover:bg-gray-700 transition-colors"
                  :title="collapsed ? t('depsPanel.expand') : t('depsPanel.collapse')">
            <i :data-lucide="collapsed ? 'chevron-up' : 'chevron-down'" class="w-4 h-4"></i>
          </button>
        </div>
        <div v-show="!collapsed" class="max-h-64 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
          <div v-for="item in installs" :key="item.name" class="px-3 py-2 space-y-1">
            <div class="flex items-center gap-2">
              <i :data-lucide="item.status === 'failed' ? 'alert-triangle' : 'package'"
                 class="w-4 h-4 flex-shrink-0"
                 :class="item.status === 'failed' ? 'text-red-500' : 'text-primary'"></i>
              <span class="text-xs font-medium text-gray-900 dark:text-white truncate flex-1">{{ item.name }}</span>
              <span v-if="item.status === 'failed'"
                    class="text-[10px] px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300">
                {{ t('depsPanel.failedBadge') }}
              </span>
              <span v-else class="text-[10px] px-1.5 py-0.5 rounded bg-primary-100 dark:bg-primary-900/40 text-primary-700 dark:text-primary-300">
                {{ t('depsPanel.installingBadge') }}
              </span>
            </div>
            <p class="text-[11px] text-gray-500 dark:text-gray-400 break-words">
              {{ t('depsPanel.packages', { list: (item.packages || []).join(', ') }) }}
            </p>
            <p v-if="item.status === 'installing' && item.last_line"
               class="text-[10px] font-mono text-gray-400 dark:text-gray-500 truncate"
               :title="item.last_line">{{ item.last_line }}</p>
            <p v-if="item.status === 'failed' && item.last_error"
               class="text-[10px] text-red-600 dark:text-red-400 break-words line-clamp-3">{{ item.last_error }}</p>
            <p v-if="item.status === 'failed' && item.next_retry_at"
               class="text-[10px] text-gray-400 dark:text-gray-500">
              {{ t('depsPanel.retryIn', { seconds: retryIn(item) }) }}
            </p>
          </div>
        </div>
      </div>
    </transition>
  `,

  data() {
    return {
      collapsed: false,
      now: Date.now() / 1000,
    };
  },

  computed: {
    installs() {
      return window.BoarAiStore ? window.BoarAiStore.state.depsInstalls : [];
    },
  },

  watch: {
    installs: {
      deep: true,
      handler(val) {
        // Auto-collapse is never forced; but a fresh install re-expands so
        // the operator sees progress without hunting for the chevron.
        if (val.length && this.collapsed && val.some((i) => i.status === 'installing')) {
          this.collapsed = false;
        }
      },
    },
  },

  mounted() {
    // 1s tick only while a failed entry shows a countdown; cheap otherwise.
    this._tick = setInterval(() => { this.now = Date.now() / 1000; }, 1000);
  },

  beforeUnmount() {
    if (this._tick) clearInterval(this._tick);
  },

  methods: {
    retryIn(item) {
      const left = Math.max(0, Math.round((item.next_retry_at || 0) - this.now));
      return left;
    },
  },

  // Icons hydrate automatically via app.js MutationObserver.
};

// Export to global scope
window.DepsInstallPanelComponent = DepsInstallPanelComponent;
