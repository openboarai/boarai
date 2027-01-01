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
    for (const el of root.querySelectorAll('[' + nameAttr + ']')) {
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

  // app.js is deferred. Observe inserted HTML, not text chunks or the SVG
  // trees produced by hydration itself. Preserve Vue's original <i> node.
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        // Removing data-lucide after hydration generates a second record.
        if (record.target.hasAttribute('data-lucide')) hydrateElement(record.target, 'data-lucide');
        continue;
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1 || node instanceof SVGElement || !node.isConnected) continue;
        if (node.hasAttribute('data-lucide')) hydrateElement(node, 'data-lucide');
        else if (node.childElementCount) hydrateRoot(node, 'data-lucide');
      }
    }
  });
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['data-lucide'],
  });
})();

const { createApp } = Vue;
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
  // Serve the production bundle for the heaviest page. Keep sessions.js as
  // the readable source and regenerate sessions.min.js with Terser when it
  // changes.
  sessions: '/static/js/pages/sessions.min.js',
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

// Share one promise between idle prefetch and navigation. A failed script
// must be removed as well as the promise, otherwise retries wait forever.
function loadPage(name) {
  if (_pageLoads.has(name)) return _pageLoads.get(name);

  const script = document.createElement('script');
  const symbol = PAGE_GLOBALS[name];
  const promise = new Promise((resolve, reject) => {
    script.src = PAGE_SCRIPTS[name];
    script.dataset.page = name;
    script.onload = () => window[symbol]
      ? resolve(window[symbol])
      : reject(new Error(symbol + ' missing after loading ' + name));
    script.onerror = () => reject(new Error('Failed to load ' + name));
    document.body.appendChild(script);
  });
  promise.catch(() => {
    script.remove();
    _pageLoads.delete(name);
  });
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

  // Never compete with a direct navigation: at most one speculative
  // download at a time, with an idle opportunity between scripts.
  const pending = Object.keys(PAGE_SCRIPTS);
  const warmNext = () => {
    if (!pending.length || document.hidden) return;
    const run = () => loadPage(pending.shift()).then(warmNext, warmNext);
    if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 3000 });
    else setTimeout(run, 400);
  };
  warmNext();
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
  mounted() {
    // theme.js ran before <body> existed. Sync its class once after mount.
    window.BoarTheme.apply(window.BoarTheme.getPreference());
    try {
      const homepage = localStorage.getItem('boarai-homepage') || 'dashboard';
      if (homepage !== 'dashboard' && router.currentRoute.value.path === '/') {
        router.push({ name: homepage });
      }
    } catch (error) {
      console.warn('Cannot restore homepage:', error);
    }
    prefetchPages();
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

// A single reactive locale serves all templates, including lazy pages.
// Only components that read it need to re-render after a language change.
const uiLocale = Vue.ref(window.i18n.getCurrentLanguage());
window.addEventListener('language-changed', () => {
  uiLocale.value = window.i18n.getCurrentLanguage();
});
app.mixin({
  computed: {
    currentLanguage() { return uiLocale.value; },
  },
  methods: {
    t(key, params) {
      void uiLocale.value;
      return window.i18n.t(key, params);
    },
  },
});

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
  mixins: [navigationTabs],
  
  template: `
    <nav class="glass-chrome md:hidden fixed bottom-statusbar left-0 right-0 border-t z-[1030]">
      <!-- Six tabs must fit a 320-360px phone without clipping: every item is
           an equal flex child (flex-1 + min-w-0) with a 10px label that can
           truncate, instead of fixed px-3 paddings that summed to 377px. -->
      <div class="flex justify-around items-stretch h-14 px-1">
        <router-link
          v-for="tab in tabs"
          :key="tab.name"
          :to="{ name: tab.name }"
          :aria-label="tab.label"
          class="relative flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 px-0.5 py-1 rounded-lg transition-all duration-200"
          :class="currentTab === tab.name 
            ? 'text-primary' 
            : 'text-gray-500 dark:text-gray-400'"
        >
          <i :data-lucide="tab.icon" class="w-[18px] h-[18px] shrink-0"></i>
          <span class="w-full truncate text-center text-[10px] font-medium leading-tight">{{ tab.shortLabel || tab.label }}</span>
        </router-link>
      </div>
    </nav>
  `,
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
  await window.i18n.ready;

  // Mount application
  // Reveal a restored selection without scrolling the containing page.
  app.directive('tab-strip', {
    mounted(el) {
      let current;
      const update = (reveal = false) => {
        const active = el.querySelector('[aria-pressed="true"]');
        if (active && (reveal || current !== active)) {
          const box = el.getBoundingClientRect(), item = active.getBoundingClientRect();
          if (item.left < box.left + 12) el.scrollLeft += item.left - box.left - 16;
          else if (item.right > box.right - 12) el.scrollLeft += item.right - box.right + 16;
        }
        current = active;
        el.classList.toggle('more-left', el.scrollLeft > 2);
        el.classList.toggle('more-right', el.scrollWidth - el.clientWidth - el.scrollLeft > 2);
      };
      const scroll = () => update();
      const observer = new ResizeObserver(() => update(true));
      observer.observe(el);
      el.addEventListener('scroll', scroll, { passive: true });
      el._strip = { update, dispose() { observer.disconnect(); el.removeEventListener('scroll', scroll); } };
      update(true);
    },
    updated(el) { el._strip.update(); },
    unmounted(el) { el._strip.dispose(); },
  });
  app.mount('#app');
  
  // Export for external access
  window.BoarAiApp = {
    app,
    router
  };
}

// Start initialization
initializeAndMount();
