/**
 * BoarAi WebUI Main Application
 * 
 * Main Vue application file that initializes the WebUI.
 * Uses TailwindCSS for styling.
 */

// ROOT-CAUSE Lucide patch (2026-07-31):
// NEVER let lucide REPLACE Vue-managed <i data-lucide> elements. lucide's
// replaceElement() does element.parentNode.replaceChild(svg, <i>), which
// detaches the <i> that Vue still references (vnode.el). A later Vue patch
// (v-if/v-else icon toggle, v-for reorder, nested lists) then inserts into a
// detached parent → "Cannot read properties of null (reading 'insertBefore')".
//
// Instead we keep the <i> element identity stable and render the <svg> INSIDE
// it. Vue can then always patch / remove / move the same element it owns, and
// the whole class of insertBefore-null crashes is eliminated everywhere
// (pages, navbar, statusbar, modals, notifications), regardless of where
// createIcons() is called (mounted, updated, watchers, timers).
(function() {
  if (!window.lucide || typeof window.lucide.createElement !== 'function') return;
  const lucide = window.lucide;
  const iconStore = lucide.icons || {};

  // Mirrors lucide's internal name normalization (toPascalCase) so kebab-case
  // data-lucide values (e.g. "send", "layout-dashboard") resolve to the
  // PascalCase keys of lucide.icons (e.g. "Send", "LayoutDashboard").
  function toPascalCase(name) {
    const camel = name.replace(/^([A-Z])|[\s-_]+(\w)/g, (m, p1, p2) => (p2 ? p2.toUpperCase() : p1.toLowerCase()));
    return camel.charAt(0).toUpperCase() + camel.slice(1);
  }

  function hydrateElement(el, nameAttr) {
    if (!el || !el.getAttribute || !el.querySelector || !el.appendChild) return false;
    const name = el.getAttribute(nameAttr);
    if (!name) return false;
    const iconNode = iconStore[name] || iconStore[toPascalCase(name)];
    if (!iconNode) return false;
    // If the same node was hydrated before and Vue re-set the attr (dynamic
    // icon), drop the stale svg so the icon can update in place.
    const existing = el.querySelector('svg');
    if (existing) existing.remove();
    // Copy presentation attributes from the <i> (class / width / height / ...).
    // Do NOT copy inline `style` — the wrapper <i> carries display:contents
    // (set below); copying it onto the svg would make the icon itself
    // display:contents and vanish.
    const attrs = {};
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      if (a.name === nameAttr || a.name === 'style') continue;
      attrs[a.name] = a.value;
    }
    const svg = lucide.createElement(iconNode, attrs);
    // The svg is built once, but Vue keeps patching the wrapper <i> — dynamic
    // :class colors (e.g. approval mode red/amber/green) would stay frozen at
    // the hydration-time value, because the copied class list is a snapshot.
    // Inheriting color from the wrapper makes the svg follow every Vue patch
    // (inline style beats the copied text-* utility class).
    if (svg.style) svg.style.color = 'inherit';
    // Keep the <i> node: put the svg inside so Vue's element reference stays valid.
    el.appendChild(svg);
    el.removeAttribute(nameAttr);
    // The wrapper must not affect layout/typography (the svg carries the size).
    if (el.style) el.style.display = 'contents';
    return true;
  }

  let pendingFrame = null;
  let pendingRoot = null;
  let pendingNameAttr = 'data-lucide';

  function hydrateRoot(root, nameAttr) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const elements = Array.from(root.querySelectorAll('[' + nameAttr + ']'));
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      // Vue may re-write the static data-lucide attr back onto an already
      // hydrated <i> (it already has an <svg>). Replacing it again would
      // recreate the svg each patch, so just strip the stale attr.
      if (el && el.querySelector && el.querySelector('svg')) {
        el.removeAttribute(nameAttr);
        continue;
      }
      hydrateElement(el, nameAttr);
    }
  }

  lucide.createIcons = function(options) {
    const opts = options || {};
    const root = opts.root || document;
    const nameAttr = opts.nameAttr || 'data-lucide';
    if (!root || typeof root.querySelectorAll !== 'function') return;
    if (opts.immediate) {
      hydrateRoot(root, nameAttr);
      return;
    }
    // Coalesce repeated mounted/updated/watch calls into one frame so icon
    // hydration does not repeatedly interleave with Vue's DOM patch cycle.
    pendingRoot = pendingRoot && pendingRoot !== root ? document : root;
    pendingNameAttr = nameAttr;
    if (pendingFrame !== null) return;
    const raf = window.requestAnimationFrame || ((fn) => window.setTimeout(fn, 0));
    pendingFrame = raf(() => {
      const targetRoot = pendingRoot || document;
      const targetNameAttr = pendingNameAttr || 'data-lucide';
      pendingFrame = null;
      pendingRoot = null;
      pendingNameAttr = 'data-lucide';
      hydrateRoot(targetRoot, targetNameAttr);
    });
  };

  // Safety net for icons injected asynchronously after the initial load: the
  // MutationObserver below hydrates each added subtree directly, so no
  // document-wide rescan is needed on stream chunks.
  if (typeof window.MutationObserver === 'function') {
    const observer = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        // Dynamic :data-lucide swap (e.g. copy→check, chevron-toggle). Vue only
        // changes the attribute, so no childList mutation fires — hydrate the
        // element directly and let hydrateElement rebuild the svg in place.
        if (m.type === 'attributes' && m.attributeName === 'data-lucide') {
          const el = m.target;
          const next = el && el.nodeType === 1 ? el.getAttribute('data-lucide') : null;
          // The removeAttribute that follows a hydration also lands here with
          // next=null: that means "icon consumed", not "icon changed". Skipping
          // it avoids a pointless second svg rebuild per icon.
          if (next !== null && next !== m.oldValue) {
            hydrateElement(el, 'data-lucide');
          }
          continue;
        }
        const added = m.addedNodes;
        if (!added || !added.length) continue;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (!node || node.nodeType !== 1) continue;
          // Hydrate only inside the newly added subtree. Scanning the whole
          // document on every stream chunk (the old scheduleMutationHydrate
          // path) was the main-thread cost that made animations stutter.
          if (node.hasAttribute && node.hasAttribute('data-lucide')) {
            hydrateElement(node, 'data-lucide');
          }
          if (node.querySelectorAll) {
            const nested = node.querySelectorAll('[data-lucide]');
            for (let k = 0; k < nested.length; k++) hydrateElement(nested[k], 'data-lucide');
          }
        }
      }
    });
    // attributes:true so dynamic :data-lucide swaps hydrate automatically; no
    // manual lucide.createIcons() calls are needed anywhere in the app.
    const observeOptions = { childList: true, subtree: true, attributes: true, attributeFilter: ['data-lucide'], attributeOldValue: true };
    if (document.body) {
      observer.observe(document.body, observeOptions);
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        observer.observe(document.body, observeOptions);
      }, { once: true });
    }
  }
})();

const { createApp, onMounted } = Vue;
const { createRouter, createWebHashHistory } = VueRouter;

// ---------------------------------------------------------------------------
// Lazy page loading
//
// The five heavy pages (sessions 431KB, settings 147KB, data 87KB, tasks 53KB,
// extensions 23KB) used to be synchronous <script> tags on every load, so
// 764KB of page code parsed before first paint even if you only looked at the
// dashboard. They are now injected on first navigation and cached after that.
//
// Dashboard, unlock and setup stay eager on purpose: dashboard is the landing
// route, and unlock/setup can be the very first screen a user ever sees, so a
// network round-trip there would delay the access gate itself.
// ---------------------------------------------------------------------------
const PAGE_SCRIPTS = {
  sessions: '/static/js/pages/sessions.js',
  tasks: '/static/js/pages/tasks.js',
  extensions: '/static/js/pages/extensions.js',
  data: '/static/js/pages/data.js',
  settings: '/static/js/pages/settings.js',
};

// Global that each lazy page assigns once its file has executed.
const PAGE_GLOBALS = {
  sessions: 'SessionsPage',
  tasks: 'TasksPage',
  extensions: 'ExtensionsPage',
  data: 'DataPage',
  settings: 'SettingsPage',
};

const _pageLoads = new Map();

/**
 * Load one page bundle once. Returns the component constructor.
 *
 * Pages are classic scripts that declare a top-level `const XxxPage`, so the
 * only way to observe completion is to poll for that global after `onload`.
 * They also must stay classic scripts: they share helpers with app.js.
 */
function loadPage(name) {
  if (_pageLoads.has(name)) return _pageLoads.get(name);

  const promise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-page="${name}"]`);
    const done = () => {
      const sym = PAGE_GLOBALS[name];
      const component = window[sym];
      if (component) return resolve(component);
      reject(new Error(`${sym} missing after loading ${name}`));
    };

    if (existing) {
      if (existing.dataset.loaded === '1') return done();
      existing.addEventListener('load', done, { once: true });
      existing.addEventListener('error', () => reject(new Error(`failed: ${name}`)), { once: true });
      return undefined;
    }

    const el = document.createElement('script');
    el.src = PAGE_SCRIPTS[name];
    el.async = false; // preserve execution order with any sibling page script
    el.dataset.page = name;
    el.addEventListener('load', () => { el.dataset.loaded = '1'; done(); }, { once: true });
    el.addEventListener('error', () => reject(new Error(`failed: ${name}`)), { once: true });
    document.body.appendChild(el);
    return undefined;
  });

  // A failed load must not be cached forever, or the tab stays broken.
  promise.catch(() => _pageLoads.delete(name));
  _pageLoads.set(name, promise);
  return promise;
}

/** Router component factory: load once, then instantiate synchronously. */
function lazyPage(name) {
  return () => loadPage(name);
}

/**
 * Warm the lazy pages once the shell is idle.
 *
 * Lazy loading trades first paint for a blank moment on first navigation; a
 * prefetch after mount hides that cost without delaying the initial render.
 * Skipped on Save-Data / 2g-quality connections, where bytes matter more than
 * the latency of a tab that may never be opened.
 */
function prefetchPages() {
  const conn = navigator.connection;
  if (conn && (conn.saveData || /^(slow-)?2g$/.test(conn.effectiveType || ''))) return;

  const run = () => Object.keys(PAGE_SCRIPTS).forEach((name) => {
    loadPage(name).catch(() => {});
  });

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 3000 });
  } else {
    setTimeout(run, 1500);
  }
}

// Define routes using separated page components
const routes = [
  { 
    path: '/', 
    redirect: { name: 'dashboard' }
  },
  { 
    path: '/dashboard', 
    name: 'dashboard',
    component: DashboardPage
  },
  { 
    path: '/sessions', 
    name: 'sessions',
    component: lazyPage('sessions')
  },
  { 
    path: '/sessions/:id', 
    name: 'sessions-detail',
    component: lazyPage('sessions')
  },
  { 
    path: '/tasks', 
    name: 'tasks',
    component: lazyPage('tasks')
  },
  { 
    path: '/extensions', 
    name: 'extensions',
    component: lazyPage('extensions')
  },
  { 
    path: '/data', 
    name: 'data',
    component: lazyPage('data')
  },
  { 
    path: '/settings', 
    name: 'settings',
    component: lazyPage('settings')
  },
  {
    // Access-gate entry. `bare` renders it without the app chrome (no navbar,
    // no status bar): there is nothing to navigate to until it succeeds.
    path: '/unlock',
    name: 'unlock',
    component: UnlockPage,
    meta: { bare: true, public: true }
  },
  {
    // First-run setup: create the access key (loopback only).
    path: '/setup',
    name: 'setup',
    component: SetupPage,
    meta: { bare: true, public: true }
  }
];

// Create router
const router = createRouter({
  history: createWebHashHistory(),
  routes
});

// Create main application
const app = createApp({
  setup() {
    // Theme state lives entirely in BoarTheme (theme.js): the DOM class,
    // storage and the theme-changed event are its contract. The root only
    // performs the one-time apply + homepage redirect; navbar/settings own
    // their own toggles.
    const initialize = async () => {
      try {
        // Re-apply from BoarTheme (already applied early in theme.js)
        if (window.BoarTheme) {
          window.BoarTheme.apply(window.BoarTheme.getPreference());
          window.BoarTheme.applyColor(window.BoarTheme.getColor());
        }

        // Redirect to configured homepage only on root path (not when route hash is set)
        const homepage = localStorage.getItem('boarai-homepage') || 'dashboard';
        if (homepage !== 'dashboard' && router.currentRoute.value.path === '/') {
          router.push({ name: homepage });
        }
      } catch (error) {
        console.error('Failed to initialize application:', error);
      }
    };

    onMounted(() => {
      initialize().then(prefetchPages);
    });

    return {};
  },
  
  computed: {
    /** Full-screen routes (`meta.bare`, i.e. the unlock page) drop the chrome. */
    isBare() {
      const meta = this.$route && this.$route.meta;
      return !!(meta && meta.bare);
    },
  },

  template: `
    <div class="app-canvas min-h-screen transition-colors duration-200">
      <!-- Navbar (hidden on full-screen routes) -->
      <navbar-component v-if="!isBare"></navbar-component>

      <!-- Main Content -->
      <main :class="isBare ? 'min-h-screen' : 'pt-navbar pb-statusbar min-h-screen'">
        <router-view></router-view>
      </main>

      <template v-if="!isBare">
        <!-- Status Bar -->
        <statusbar-component></statusbar-component>

        <!-- Bottom Navigation (Mobile) -->
        <bottom-nav-component></bottom-nav-component>
      </template>

      <!-- Global Components -->
      <notification-component></notification-component>
      <deps-install-panel-component></deps-install-panel-component>
      <loading-overlay-component></loading-overlay-component>
      <confirm-dialog-component></confirm-dialog-component>
    </div>
  `
});

/**
 * Global i18n mixin — single source for currentLanguage / t() /
 * handleLanguageChange + the language-changed listener. Every component
 * inherits these; components that need extra work on language change simply
 * override handleLanguageChange() (which the listener still calls).
 */
const I18nMixin = {
  data() {
    return {
      currentLanguage: window.i18n ? window.i18n.getCurrentLanguage() : 'en',
    };
  },
  mounted() {
    window.addEventListener('language-changed', this.handleLanguageChange);
  },
  beforeUnmount() {
    window.removeEventListener('language-changed', this.handleLanguageChange);
  },
  methods: {
    t(key, params) {
      const lang = this.currentLanguage; // reactive dependency for re-render
      if (window.i18n && typeof window.i18n.t === 'function') return window.i18n.t(key, params);
      return key || '';
    },
    handleLanguageChange() {
      this.currentLanguage = window.i18n ? window.i18n.getCurrentLanguage() : 'en';
      // Pages with language-dependent derived state (tab labels, filter
      // options) implement onLanguageChanged() instead of re-overriding the
      // whole listener handler.
      if (typeof this.onLanguageChanged === 'function') this.onLanguageChanged();
    },
  },
};
app.mixin(I18nMixin);

// Register components
// Register unified UI component library (BaseModal/BaseButton/TabBar/...)
if (window.registerUiComponents) window.registerUiComponents(app);

app.component('navbar-component', NavbarComponent);
app.component('statusbar-component', StatusbarComponent);

// Register new global components
app.component('notification-component', NotificationComponent);
app.component('deps-install-panel-component', DepsInstallPanelComponent);
app.component('loading-component', LoadingComponent);
app.component('loading-overlay-component', LoadingOverlayComponent);
app.component('empty-state-component', EmptyStateComponent);
app.component('confirm-dialog-component', ConfirmDialogComponent);
app.component('line-chart', LineChartComponent);
app.component('donut-chart', DonutChartComponent);
app.component('sparkline', SparklineComponent);

// Create bottom navigation component
const BottomNavComponent = {
  name: 'BottomNav',
  
  template: `
    <nav class="glass-chrome md:hidden fixed bottom-statusbar left-0 right-0 border-t z-[1030]">
      <!-- Six tabs must fit a 320-360px phone without clipping: every item is
           an equal flex child (flex-1 + min-w-0) with a 10px label that can
           truncate, instead of fixed px-3 paddings that summed to 377px. -->
      <div class="flex justify-around items-stretch h-14 px-1">
        <router-link
          v-for="tab in tabs"
          :key="tab.name"
          :to="tab.path"
          class="relative flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 px-0.5 py-1 rounded-lg transition-all duration-200"
          :class="currentTab === tab.name 
            ? 'text-primary' 
            : 'text-gray-500 dark:text-gray-400'"
          @click="handleTabClick(tab)"
        >
          <i :data-lucide="tab.icon" class="w-[18px] h-[18px] shrink-0"></i>
          <span class="w-full truncate text-center text-[10px] font-medium leading-tight">{{ tab.label }}</span>
        </router-link>
      </div>
    </nav>
  `,
  
  data() {
    return {
      currentTab: 'dashboard',
    };
  },
  
  computed: {
    activeTab() {
      const route = this.$route;
      if (route) {
        const name = route.name || '';
        if (name === 'sessions' || name === 'sessions-detail') return 'sessions';
        const tab = this.tabs.find(t => t.name === name);
        return tab ? tab.name : 'dashboard';
      }
      return 'dashboard';
    },
    
    tabs() {
      // Depend on currentLanguage (from global I18nMixin) so labels recompute
      const _lang = this.currentLanguage;
      return [
        { name: 'dashboard', label: this.t('nav.home'), icon: 'layout-dashboard', path: '/dashboard' },
        { name: 'sessions', label: this.t('nav.chat'), icon: 'message-square', path: '/sessions' },
        { name: 'tasks', label: this.t('nav.tasks'), icon: 'list-checks', path: '/tasks' },
        { name: 'extensions', label: this.t('nav.extensions'), icon: 'puzzle', path: '/extensions' },
        { name: 'data', label: this.t('nav.data'), icon: 'database', path: '/data' },
        { name: 'settings', label: this.t('nav.settings'), icon: 'settings', path: '/settings' }
      ];
    }
  },
  
  watch: {
    '$route'() {
      this.currentTab = this.activeTab;
    }
  },
  
  mounted() {
    this.currentTab = this.activeTab;
  },

  // Icons hydrate automatically via app.js MutationObserver (childList +
  // data-lucide attribute changes). No manual createIcons calls needed.

  methods: {
    handleTabClick(tab) {
      this.currentTab = tab.name;
    }
  }
};

app.component('bottom-nav-component', BottomNavComponent);

// Use router
app.use(router);

// Install store
if (window.BoarAiStore) {
  app.use(window.BoarAiStore);
}

// =========================================================================
// Access gate
// =========================================================================
// The gate is transport-level (cookies), so the SPA only has to answer one
// question: "is this browser unlocked?" Everything else — 401 shapes, tickets,
// device lists — lives in auth.js / the server.
const UNLOCK_ROUTE = 'unlock';
const SETUP_ROUTE = 'setup';

router.beforeEach(async (to) => {
  if (to.meta && to.meta.public) return true;
  if (!window.BoarAiAuth) return true;

  let gate;
  try {
    gate = await window.BoarAiAuth.status();
  } catch (_) {
    // Server unreachable: render the page and let it show its own error.
    // Bouncing to /unlock or /setup here would hide a real outage behind a
    // credential prompt.
    return true;
  }
  // First-run setup mode: no key exists yet → redirect to setup page.
  if (gate && gate.must_setup) {
    return {
      name: SETUP_ROUTE,
      query: to.fullPath && to.fullPath !== '/' ? { next: to.fullPath } : {},
    };
  }
  // Normal unlock mode.
  if (gate && gate.must_unlock) {
    return {
      name: UNLOCK_ROUTE,
      query: to.fullPath && to.fullPath !== '/' ? { next: to.fullPath } : {},
    };
  }
  return true;
});

// Any 401 (`auth_required` or `auth_setup_required`) — rotated key, revoked
// device, expired cookie, or unclaimed instance — lands on the appropriate page.
window.addEventListener('boarai-auth-required', () => {
  const current = router.currentRoute.value;
  if (!current) return;
  // Already on a credential page: it owns its own mode switching (setup →
  // dashboard once claimed, unlock → setup via its CTA). Re-routing here would
  // just fight the page and risk a redirect loop.
  if (current.name === SETUP_ROUTE || current.name === UNLOCK_ROUTE) return;

  // Determine which page based on whether a key exists.
  window.BoarAiAuth.status().then((gate) => {
    if (gate && gate.must_setup) {
      router.replace({
        name: SETUP_ROUTE,
        query: current.fullPath && current.fullPath !== '/' ? { next: current.fullPath } : {},
      });
    } else {
      router.replace({
        name: UNLOCK_ROUTE,
        query: current.fullPath && current.fullPath !== '/' ? { next: current.fullPath } : {},
      });
    }
  }).catch(() => {
    // Server down: stay on current page.
  });
});

// Initialize i18n and mount application
async function initializeAndMount() {
  // Wait for i18n to initialize
  if (window.i18n && window.i18n.initI18n) {
    await window.i18n.initI18n();
  }
  
  // Mount application
  app.mount('#app');
  
  // Export for external access
  window.BoarAiApp = {
    app,
    router
  };
}

// Start initialization
initializeAndMount();
