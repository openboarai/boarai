/**
 * Status Bar Component for BoarAi WebUI
 * 
 * Bottom status bar showing connection status, system info, and uptime.
 * Uses TailwindCSS for styling.
 * Uses Lucide Icons for all icons.
 * Fetches real server metrics from /api/status.
 */

const StatusbarComponent = {
  name: 'Statusbar',
  
  template: `
    <footer class="glass-chrome fixed bottom-0 left-0 right-0 h-statusbar border-t flex items-center px-3 md:px-4 text-xs text-gray-500 dark:text-gray-400 z-[1030]">
      <!-- Connection status. On phones the bar is only 28px tall and keeps a
           single readout (latency) plus this colour dot, so the "WS /
           CONNECTED" wording is desktop-only. -->
      <div class="flex items-center gap-1.5 px-1 sm:px-2 py-0.5 sm:py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
        <span class="relative flex h-2 w-2 shrink-0">
          <span class="absolute inline-flex h-full w-full rounded-full opacity-75"
                :class="{
                  'bg-mint animate-ping': connectionStatus === 'connected',
                  'bg-error': connectionStatus === 'disconnected',
                  'bg-sun animate-pulse': connectionStatus === 'connecting'
                }"></span>
          <span class="relative inline-flex rounded-full h-2 w-2"
                :class="{
                  'bg-mint': connectionStatus === 'connected',
                  'bg-error': connectionStatus === 'disconnected',
                  'bg-sun': connectionStatus === 'connecting'
                }"></span>
        </span>
        <span class="text-gray-500 dark:text-gray-400 hidden sm:inline">{{ t('statusbar.ws') }}</span>
        <span class="font-medium whitespace-nowrap hidden sm:inline"
              :class="{
                'text-mint-700 dark:text-mint-300': connectionStatus === 'connected',
                'text-error': connectionStatus === 'disconnected',
                'text-sun-700 dark:text-sun-300': connectionStatus === 'connecting'
              }">
          {{ connectionStatusText }}
        </span>
      </div>
      
      <!-- Separator -->
      <div class="w-px h-4 bg-gray-200 dark:bg-gray-700 mx-1 hidden sm:block"></div>
      
      <!-- System Environment (hidden on phones: too wide for one line) -->
      <div class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
        <i data-lucide="monitor" class="w-3.5 h-3.5"></i>
        <span class="text-gray-500 dark:text-gray-400 hidden md:inline">{{ t('statusbar.kernel') }}</span>
        <span class="font-medium text-gray-700 dark:text-gray-300">{{ systemEnv }}</span>
      </div>
      
      <!-- Separator -->
      <div class="w-px h-4 bg-gray-200 dark:bg-gray-700 mx-1 hidden md:block"></div>
      
      <!-- Latency: one round-trip to /api/status. The old "HTTP / WS" pair
           printed the same number twice (WS was only estimated from HTTP), and
           a sample taken while the tab was hidden measured the browser's
           background throttling rather than the server — hence the single,
           hidden-guarded readout. -->
      <div class="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
        <i data-lucide="zap" class="w-3.5 h-3.5"></i>
        <span class="text-gray-500 dark:text-gray-400 hidden lg:inline">{{ t('statusbar.latency') }}</span>
        <span class="font-medium whitespace-nowrap" :class="latencyColorClass">{{ latencyLabel }}</span>
      </div>
      
      <!-- Right Section (pushed to right). Uptime and connection count are
           desktop/tablet only: the phone bar keeps latency as the single
           metric (see the decision to shrink it to 28px). -->
      <div class="ml-auto flex items-center">
        <!-- Server Uptime -->
        <div class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
          <i data-lucide="clock" class="w-3.5 h-3.5"></i>
          <span class="text-gray-500 dark:text-gray-400 hidden lg:inline">{{ t('statusbar.uptime') }}</span>
          <span class="font-mono font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">{{ serverUptime }}</span>
        </div>
        
        <!-- Separator -->
        <div class="w-px h-4 bg-gray-200 dark:bg-gray-700 mx-1 hidden lg:block"></div>
        
        <!-- Memory Usage (hidden on phones: keeps the bar single-line) -->
        <div class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
          <i data-lucide="hard-drive" class="w-3.5 h-3.5"></i>
          <span class="text-gray-500 dark:text-gray-400 hidden xl:inline">{{ t('statusbar.memory') }}</span>
          <span class="font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">{{ serverMemory }}</span>
        </div>
        
        <!-- Separator -->
        <div class="w-px h-4 bg-gray-200 dark:bg-gray-700 mx-1 hidden md:block"></div>
        
        <!-- WS Connections -->
        <div class="hidden md:flex items-center gap-1.5 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800 cursor-default transition-colors duration-150">
          <i data-lucide="users" class="w-3.5 h-3.5"></i>
          <span class="text-gray-500 dark:text-gray-400 hidden xl:inline">{{ t('statusbar.connections') }}</span>
          <span class="font-medium text-gray-700 dark:text-gray-300 whitespace-nowrap">{{ wsConnections }}</span>
        </div>
      </div>
    </footer>
  `,
  
  data() {
    return {
      connectionStatus: 'disconnected',
      systemEnv: '--',
      httpLatency: 0,
      serverUptime: '--',
      serverMemory: '--',
      wsConnections: 0,
      statsInterval: null,
      uptimeInterval: null,
      _serverStartSec: 0,
    };
  },
  
  computed: {
    connectionStatusText() {
      const statusMap = {
        'connected': this.t('statusbar.connected'),
        'disconnected': this.t('statusbar.disconnected'),
        'connecting': this.t('statusbar.connecting')
      };
      return statusMap[this.connectionStatus] || 'UNKNOWN';
    },
    // httpLatency < 0 means the probe failed; 0 means no sample yet.
    latencyLabel() {
      return this.httpLatency > 0 ? this.httpLatency + 'ms' : '--';
    },
    latencyColorClass() {
      const v = this.httpLatency;
      if (v > 0 && v < 50) return 'text-mint-700 dark:text-mint-300';
      if (v >= 50 && v < 200) return 'text-sun-700 dark:text-sun-300';
      if (v >= 200) return 'text-red-600 dark:text-red-400';
      return 'text-gray-700 dark:text-gray-300';
    }
  },
  
  mounted() {
    this.initialize();
    this.startUptimeTimer();
    this.startStatsTimer();
    // A sample taken while the tab is hidden measures the browser's background
    // throttling, not the server (the 30s timer fires late and the round-trip
    // spans the whole hidden window). Re-probe as soon as the tab is visible
    // again so the readout shows a real value right after switching back.
    this._onVisibility = () => {
      if (!document.hidden) this.updateStats();
    };
    document.addEventListener('visibilitychange', this._onVisibility);
    // language-changed listener + currentLanguage provided by global I18nMixin
    // Reactively track WS connection status
    if (window.BoarAiStore && window.BoarAiStore.state) {
      this._onConnectionChangeStore = (status) => {
        this.connectionStatus = status || 'disconnected';
      };
      window.BoarAiStore.state._onConnectionChange = this._onConnectionChangeStore;
      // Server-broadcast status snapshot (30s) feeds env/memory/uptime/ws
      // counters; seed immediately from the last one when remounting (page
      // switch) so the bar never shows '--' while a snapshot is fresh.
      this._onSystemSnapshot = (payload) => this._applyStatusBody(payload);
      window.BoarAiStore.onSystemSnapshot = this._onSystemSnapshot;
      const seeded = window.BoarAiStore.state.lastSystemSnapshot;
      if (seeded && (Date.now() - (window.BoarAiStore.state.lastSystemSnapshotAt || 0)) < 75000) {
        this._applyStatusBody(seeded);
      }
    }
  },
  
  // Icons hydrate automatically via app.js MutationObserver. This component
  // re-renders every second (uptime tick) — no full-page icon scans needed.

  beforeUnmount() {
    this.stopUptimeTimer();
    this.stopStatsTimer();
    if (this._onVisibility) {
      document.removeEventListener('visibilitychange', this._onVisibility);
      this._onVisibility = null;
    }
    const state = window.BoarAiStore && window.BoarAiStore.state;
    if (state && state._onConnectionChange === this._onConnectionChangeStore) {
      state._onConnectionChange = null;
    }
    if (window.BoarAiStore && window.BoarAiStore.onSystemSnapshot === this._onSystemSnapshot) {
      window.BoarAiStore.onSystemSnapshot = null;
    }
  },
  
  methods: {
    initialize() {
      this.syncConnectionStatus();
      // Latency ping immediately; metrics come from the broadcast snapshot
      // (seeded in mounted) or the stale-snapshot self-heal in updateStats.
      this.updateStats();
    },
    
    syncConnectionStatus() {
      if (window.BoarAiStore && window.BoarAiStore.state) {
        this.connectionStatus = window.BoarAiStore.state.connectionStatus || 'disconnected';
      }
    },
    
    startUptimeTimer() {
      this.uptimeInterval = setInterval(() => {
        if (document.hidden) return;
        this.tickUptime();
      }, 1000);
    },
    
    stopUptimeTimer() {
      if (this.uptimeInterval) {
        clearInterval(this.uptimeInterval);
        this.uptimeInterval = null;
      }
    },
    
    tickUptime() {
      if (this._serverStartSec <= 0) return;
      const elapsed = Math.floor(Date.now() / 1000) - this._serverStartSec;
      const hours = Math.floor(elapsed / 3600);
      const minutes = Math.floor((elapsed % 3600) / 60);
      const seconds = elapsed % 60;
      if (hours > 0) {
        this.serverUptime = [hours.toString().padStart(2, '0'), minutes.toString().padStart(2, '0'), seconds.toString().padStart(2, '0')].join(':');
      } else {
        this.serverUptime = [minutes.toString().padStart(2, '0'), seconds.toString().padStart(2, '0')].join(':');
      }
    },
    
    startStatsTimer() {
      this.statsInterval = setInterval(() => {
        // Skip background tabs: the readout is invisible there, and a hidden
        // tab polling every 30s is pure waste (and wakes the radio on mobile).
        if (document.hidden) return;
        this.updateStats();
      }, 30000);
    },
    
    stopStatsTimer() {
      if (this.statsInterval) {
        clearInterval(this.statsInterval);
        this.statsInterval = null;
      }
    },
    
    async updateStats() {
      this.syncConnectionStatus();
      // Latency: a zero-aggregation WS ping (the old probe shipped the whole
      // status body just to time the round-trip). No HTTP connection is used
      // while the socket is up.
      await this._measureLatency();
      // Metrics normally arrive via the 30s server broadcast. If the snapshot
      // is missing/stale (server older than the feature, broadcast stalled),
      // self-heal with one request/response pull.
      const snapAge = Date.now() - ((window.BoarAiStore?.state?.lastSystemSnapshotAt) || 0);
      if (snapAge > 75000) await this._fetchStatusOnce();
    },

    async _measureLatency() {
      // Background tabs throttle timers and networking: a round-trip started
      // or finished while hidden measures the throttling window (hundreds of
      // seconds), not server latency. Skip such samples entirely.
      if (document.hidden) return;
      if (this._pingInFlight) return;
      this._pingInFlight = true;
      const timedHttp = async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10000);
        try {
          await fetch('/api/status', { signal: ctrl.signal });
        } finally {
          clearTimeout(timer);
        }
      };
      const start = performance.now();
      try {
        const store = window.BoarAiStore;
        if (store && store._ws && store._ws.readyState === WebSocket.OPEN) {
          try {
            await store._sendWsMessage('system.ping', {}, 3000);
          } catch (e) {
            // A failed ping is not proof the HTTP path is down (the request
            // queue may just be congested): measure once over HTTP before
            // giving up, same as pollViaWsOrHttp does for status pulls.
            await timedHttp();
          }
        } else {
          await timedHttp();
        }
        const rtt = Math.round(performance.now() - start);
        // Guard the tail too: the response may land after the tab went hidden
        // and been delayed by throttling. Anything over 30s cannot be a real
        // local-server round-trip — drop it rather than show a bogus number.
        if (!document.hidden && rtt >= 0 && rtt <= 30000) {
          this.httpLatency = rtt;
        }
      } catch (e) {
        // Timeout/abort shows as '--' (httpLatency -1).
        this.httpLatency = -1;
      } finally {
        this._pingInFlight = false;
      }
    },

    async _fetchStatusOnce() {
      if (this._statusInFlight) return;
      this._statusInFlight = true;
      try {
        const data = (window.BoarAiStore && window.BoarAiStore.pollViaWsOrHttp)
          ? await window.BoarAiStore.pollViaWsOrHttp('system.status', {}, '/api/status', 10000)
          : await (await fetch('/api/status')).json();
        this._applyStatusBody(data);
      } catch (e) {
        this.httpLatency = -1;
      } finally {
        this._statusInFlight = false;
      }
    },

    /** Apply one status body (snapshot broadcast OR request/response pull). */
    _applyStatusBody(data) {
      if (!data) return;
      if (data.system) {
        const sys = data.system;
        this.systemEnv = `${sys.os} ${sys.os_release} · Py ${sys.python}`;
      }
      if (data.server) {
        // Store server start time for local uptime ticking
        this._serverStartSec = Math.floor(Date.now() / 1000) - (data.server.uptime_sec || 0);
        this.serverMemory = data.server.memory_mb > 0
          ? this.formatMemory(data.server.memory_mb)
          : '--';
        this.wsConnections = data.server.ws_clients || 0;
      }
    },
    
    formatMemory(mb) {
      if (mb >= 1024) {
        return (mb / 1024).toFixed(1) + ' GB';
      }
      if (mb < 1) return '--';
      return Math.round(mb) + ' MB';
    },
    
    setConnectionStatus(status) {
      this.connectionStatus = status;
    },
    
    setLatency(value) {
      this.httpLatency = value;
    },
    
    setMemoryUsage(value) {
      this.serverMemory = value;
    },
    
    setActiveConnections(value) {
      this.wsConnections = value;
    }
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = StatusbarComponent;
}