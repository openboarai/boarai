/**
 * Navbar Component for BoarAi WebUI
 * 
 * Top navigation bar with logo, tabs, and user info.
 * Uses TailwindCSS for styling + CSS variables for theming.
 * Supports internationalization (i18n).
 * Uses Lucide Icons for all icons.
 */

const NavbarComponent = {
  name: 'Navbar',
  
  template: `
    <nav class="glass-chrome fixed top-0 left-0 right-0 h-navbar border-b flex items-center px-4 md:px-6 z-[1030] transition-all duration-200"
         :class="{ 'is-scrolled': isScrolled }">
      
      <!-- Logo (matches favicon: peach-pink boar head with warm drop shadow) -->
      <div class="flex items-center gap-2 cursor-pointer select-none group" @click="goToHome">
        <svg class="w-7 h-7 group-hover:scale-110 transition-transform duration-200"
             viewBox="0 0 256 256" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="navBoarGrad" x1="40" y1="30" x2="216" y2="230" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="#FFC2D6"/>
              <stop offset="50%" stop-color="#FFA3C2"/>
              <stop offset="100%" stop-color="#F279A6"/>
            </linearGradient>
            <filter id="navBoarShadow" x="-15%" y="-15%" width="130%" height="130%">
              <feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#E06392" flood-opacity="0.22"/>
            </filter>
          </defs>
          <g filter="url(#navBoarShadow)">
            <path d="M128 54C146 54,160 58,172 65C186 48,218 46,224 66C230 84,212 102,202 110C220 128,226 156,208 184C186 214,152 218,128 218C104 218,70 214,48 184C30 156,36 128,54 110C44 102,26 84,32 66C38 46,70 48,84 65C96 58,110 54,128 54Z" fill="url(#navBoarGrad)"/>
            <path d="M58 76C66 68,78 72,84 82" stroke="#AD3E68" stroke-width="5.5" stroke-linecap="round" fill="none" opacity="0.55"/>
            <path d="M198 76C190 68,178 72,172 82" stroke="#AD3E68" stroke-width="5.5" stroke-linecap="round" fill="none" opacity="0.55"/>
            <ellipse cx="70" cy="134" rx="13" ry="7.5" fill="#FF5C93" opacity="0.32"/>
            <ellipse cx="186" cy="134" rx="13" ry="7.5" fill="#FF5C93" opacity="0.32"/>
            <circle cx="90" cy="115" r="10.5" fill="#6E2646"/>
            <circle cx="93.5" cy="111.5" r="3.6" fill="#FFFFFF"/>
            <circle cx="87.5" cy="117.5" r="1.6" fill="#FFFFFF" opacity="0.85"/>
            <circle cx="166" cy="115" r="10.5" fill="#6E2646"/>
            <circle cx="169.5" cy="111.5" r="3.6" fill="#FFFFFF"/>
            <circle cx="163.5" cy="117.5" r="1.6" fill="#FFFFFF" opacity="0.85"/>
            <rect x="93" y="138" width="70" height="44" rx="22" fill="#FFF0F5" stroke="#AD3E68" stroke-width="6"/>
            <rect x="114" y="152" width="7" height="15" rx="3.5" fill="#AD3E68"/>
            <rect x="135" y="152" width="7" height="15" rx="3.5" fill="#AD3E68"/>
          </g>
        </svg>
        <span class="text-lg font-bold text-primary tracking-tight hidden sm:inline">BoarAi</span>
        <span class="text-gray-500 dark:text-gray-400 text-sm hidden sm:inline">|</span>
      </div>
      
      <!-- Navigation Tabs (desktop / tablet).
           Between 768 and 1023px six labelled tabs plus the right-hand
           controls overrun the bar, so the label is hidden and the icon
           carries the tab with a title tooltip (the icon alone is 40px). -->
      <div class="navbar-tabs hidden md:flex items-center justify-center gap-1 flex-1 min-w-0">
        <router-link
          v-for="tab in tabs"
          :key="tab.name"
          :to="tab.path"
          :title="tab.label"
          :aria-label="tab.label"
          class="relative flex items-center gap-1.5 px-3 py-1.5 rounded-control text-sm font-medium transition-all duration-200 whitespace-nowrap"
          :class="currentTab === tab.name 
            ? 'navbar-tab-active' 
            : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-primary/10 dark:hover:bg-primary/20'"
          @click="handleTabClick(tab)"
        >
          <i :data-lucide="tab.icon" class="w-4 h-4"></i>
          <span class="navbar-tab-label">{{ tab.label }}</span>
          <!-- Update badge: a newer release is known. The badge ITSELF is the
               jump-to-About target; clicking the Settings tab elsewhere
               behaves exactly as before. -->
          <span v-if="tab.name === 'settings' && showUpdateBadge"
                class="absolute -top-0.5 -right-0.5 flex items-center justify-center min-w-4 h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold leading-none ring-2 ring-white dark:ring-gray-900 cursor-pointer"
                :title="updateBadgeTitle"
                @click.stop.prevent="goToAboutUpdate">↑</span>
        </router-link>
      </div>
      
      <!-- Spacer for mobile -->
      <div class="flex-1 md:hidden"></div>
      
      <!-- Right Controls -->
      <div class="flex items-center gap-2">
        <!-- Pending approval badge (security gate). Surfaced globally so the
             user notices a tool waiting for approval even on other pages. -->
        <button v-if="pendingApprovalCount > 0"
                type="button"
                @click="goToPendingApproval"
                class="relative flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm font-medium text-sun-800 dark:text-sun-200 bg-sun-100 dark:bg-sun-900/40 hover:bg-sun-200 dark:hover:bg-sun-900/60 transition-colors"
                :title="t('common.toolConfirm') || 'Tool Execution Required'">
          <i data-lucide="shield-alert" class="w-4 h-4"></i>
          <span class="hidden sm:inline">{{ pendingApprovalCount }}</span>
          <span class="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-sun-400 text-sun-900 text-[10px] font-bold flex items-center justify-center leading-none">
            {{ pendingApprovalCount }}
          </span>
        </button>

        <!-- Language Switcher (@click.stop avoids document outside-handler closing on open) -->
        <div class="relative language-switcher" @click.stop>
          <button type="button"
                  @click.stop="toggleLanguageMenu"
                  class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-all duration-200 hover:bg-gray-100 dark:hover:bg-gray-800"
                  :class="showLanguageMenu ? 'bg-gray-100 dark:bg-gray-800' : ''"
                  :aria-expanded="showLanguageMenu ? 'true' : 'false'">
            <i data-lucide="globe" class="w-4 h-4"></i>
            <span class="hidden sm:inline">{{ currentLanguageLabel }}</span>
            <i data-lucide="chevron-down" class="w-3 h-3"></i>
          </button>
          
          <!-- Language Dropdown -->
          <div v-if="showLanguageMenu" 
               class="absolute top-full right-0 mt-2 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-xl min-w-[120px] z-[1000] overflow-hidden"
               @click.stop>
            <button type="button"
                    v-for="lang in languages" 
                    :key="lang.code"
                    @click.stop="setLanguage(lang.code)"
                    class="w-full flex items-center gap-3 px-4 py-3 text-left text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer transition-colors duration-150"
                    :class="currentLanguage === lang.code ? 'bg-primary/10 text-primary' : ''">
              <i :data-lucide="lang.icon" class="w-4 h-4"></i>
              <span class="text-sm">{{ lang.label }}</span>
            </button>
          </div>
        </div>
        
        <!-- Theme Switcher -->
        <button @click="toggleTheme" 
                class="flex items-center justify-center w-9 h-9 rounded-lg transition-all duration-200 hover:bg-gray-100 dark:hover:bg-gray-800"
                :title="themeLabel">
          <svg v-if="resolvedTheme === 'dark'" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"></path>
          </svg>
          <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="4"></circle>
            <path d="M12 2v2"></path>
            <path d="M12 20v2"></path>
            <path d="m4.93 4.93 1.41 1.41"></path>
            <path d="m17.66 17.66 1.41 1.41"></path>
            <path d="M2 12h2"></path>
            <path d="M20 12h2"></path>
            <path d="m6.34 17.66-1.41 1.41"></path>
            <path d="m19.07 4.93-1.41 1.41"></path>
          </svg>
        </button>
      </div>
    </nav>
  `,
  
  data() {
    return {
      isScrolled: false,
      showLanguageMenu: false,
      currentTab: 'dashboard',
      theme: window.BoarTheme.getPreference(),
      resolvedThemeState: window.BoarTheme.getResolved(),
      languages: [
        { code: 'en', label: 'English', icon: 'languages' },
        { code: 'zh', label: '中文', icon: 'languages' }
      ]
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
      // Depend on currentLanguage to trigger re-computation on language change
      const lang = this.currentLanguage;
      return [
        { 
          name: 'dashboard', 
          label: this.t('nav.home'), 
          icon: 'layout-dashboard', 
          path: '/dashboard'
        },
        { 
          name: 'sessions', 
          label: this.t('nav.chat'), 
          icon: 'message-square', 
          path: '/sessions'
        },
        { 
          name: 'tasks', 
          label: this.t('nav.tasks'), 
          icon: 'list-checks', 
          path: '/tasks'
        },
        { 
          name: 'extensions', 
          label: this.t('nav.extensions'), 
          icon: 'puzzle', 
          path: '/extensions'
        },
        { 
          name: 'data', 
          label: this.t('nav.data'), 
          icon: 'database', 
          path: '/data'
        },
        { 
          name: 'settings', 
          label: this.t('nav.settings'), 
          icon: 'settings', 
          path: '/settings'
        }
      ];
    },
    
    currentLanguageLabel() {
      const lang = this.languages.find(l => l.code === this.currentLanguage);
      return lang ? lang.label : 'English';
    },
    
    resolvedTheme() {
      return this.resolvedThemeState;
    },

    themeIcon() {
      // Icon reflects effective appearance (system preference may resolve either way)
      return this.resolvedTheme === 'dark' ? 'moon' : 'sun';
    },
    
    themeLabel() {
      if (this.theme === 'system') return this.t('common.system');
      return this.resolvedTheme === 'dark' ? this.t('common.dark') : this.t('common.light');
    },
    
    pendingApprovalCount() {
      const pa = window.BoarAiStore ? window.BoarAiStore.state.pendingApprovals : {};
      return Object.keys(pa).length;
    },

    // A newer release is known (lit until the server actually updates).
    showUpdateBadge() {
      const s = window.BoarAiStore ? window.BoarAiStore.state : null;
      return !!(s && s.updateAvailable);
    },

    updateBadgeTitle() {
      const s = window.BoarAiStore ? window.BoarAiStore.state : null;
      const version = (s && s.updateAvailable) || '';
      return this.t('notifications.updateAvailable', { version }) || 'New version available';
    }
  },
  
  watch: {
    '$route'(to) {
      this.currentTab = this.activeTab;
    }
  },
  
  mounted() {
    this.currentTab = this.activeTab;
    
    // Theme is owned by BoarTheme (applied early); just sync local state
    this.theme = window.BoarTheme.getPreference();
    window.BoarTheme.apply(this.theme);
    
    window.addEventListener('scroll', this.handleScroll);
    document.addEventListener('click', this.handleClickOutside);
    window.addEventListener('theme-changed', this.handleThemeChange);
    // Lazy update discovery on every shell load (page refresh / post-unlock):
    // the server's 2h checker TTL bounds the real network rate.
    if (window.BoarAiStore) window.BoarAiStore.actions.refreshUpdateStatus();
    // language-changed listener + currentLanguage provided by global I18nMixin
  },
  
  // Icons hydrate automatically via app.js MutationObserver.

  beforeUnmount() {
    window.removeEventListener('scroll', this.handleScroll);
    document.removeEventListener('click', this.handleClickOutside);
    window.removeEventListener('theme-changed', this.handleThemeChange);
  },
  
  methods: {
    handleThemeChange(event) {
      const detail = event.detail || {};
      this.theme = detail.theme || window.BoarTheme.getPreference();
      this.resolvedThemeState = detail.resolved || window.BoarTheme.getResolved();
    },
    
    handleScroll() {
      this.isScrolled = window.scrollY > 10;
    },
    
    handleClickOutside(event) {
      // Close language menu when clicking outside (ignore while just opened)
      if (this._langMenuIgnoreOutside) return;
      const languageMenu = this.$el.querySelector('.language-switcher');
      if (languageMenu && !languageMenu.contains(event.target)) {
        this.showLanguageMenu = false;
      }
    },
    
    goToHome() {
      const homepage = localStorage.getItem('boarai-homepage') || 'dashboard';
      this.$router.push({ name: homepage });
      this.currentTab = homepage;
    },

    goToPendingApproval() {
      const pa = window.BoarAiStore ? window.BoarAiStore.state.pendingApprovals : {};
      const firstId = Object.keys(pa)[0];
      if (firstId) {
        this.currentTab = 'sessions';
        this.$router.push({ name: 'sessions-detail', params: { id: firstId } });
      }
    },
    
    handleTabClick(tab) {
      this.currentTab = tab.name;
      this.showLanguageMenu = false;
    },

    // The update badge's own click: straight to Settings → About. The badge
    // stays lit until the server actually updates.
    goToAboutUpdate() {
      this.$router.push({ path: '/settings', query: { tab: 'about' } });
    },
    
    toggleLanguageMenu() {
      const next = !this.showLanguageMenu;
      this.showLanguageMenu = next;
      // Opening: ignore the same-tick document click that opened the menu
      if (next) {
        this._langMenuIgnoreOutside = true;
        this.$nextTick(() => {
          setTimeout(() => { this._langMenuIgnoreOutside = false; }, 0);
        });
      }
    },
    
    async setLanguage(langCode) {
      this.showLanguageMenu = false;
      if (!window.i18n) return;
      try {
        await window.i18n.setLanguage(langCode);
        // currentLanguage updates via global I18nMixin listener; icons hydrate
        // automatically via app.js MutationObserver.
      } catch (error) {
        console.error('Failed to set language:', error);
      }
    },
    
    toggleTheme() {
      const result = window.BoarTheme.toggle();
      this.theme = result.preference;
      this.resolvedThemeState = result.resolved;
      // Defensive re-apply in case another listener raced
      window.BoarTheme.apply(result.preference);
    }
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = NavbarComponent;
}
