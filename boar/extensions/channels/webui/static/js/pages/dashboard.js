/**
 * Dashboard Page Component
 *
 * Real data dashboard showing token usage, sessions, extensions, LLM status
 * and recent requests — all from live API endpoints.
 * Uses TailwindCSS for styling. Supports i18n. Uses Lucide Icons.
 */

const dashboardTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hourCycle: 'h23' });

const DashboardPage = {
  name: 'DashboardPage',

  template: `
    <div class="page-shell animate-fade-in">

      <header class="overview-heading">
        <h1>{{ t('dashboard.overview') }}</h1>
        <span v-if="statsFailed" role="alert">{{ t('dashboard.failed') }}</span>
        <base-button variant="secondary" icon="refresh-cw" size="sm" :loading="refreshing" @click="loadAll(true)">
          {{ t(statsFailed ? 'common.retry' : 'common.refresh') }}
        </base-button>
      </header>

      <!-- 4 Stat Cards: 2x2 on phones (a single column wastes half the
           viewport), 4 across from 1024px. -->
      <div :aria-busy="initialLoad" :class="{ 'metrics-open': metricsOpen }" class="overview-metrics grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-6">

        <!-- Tokens Card -->
        <stat-card :label="t('dashboard.totalTokens')" :value="formatNumber(tokens.total)"
                   icon="coins" icon-bg="bg-primary/10" icon-class="text-primary">
          <div class="${UiClasses.statRow} text-xs mb-2">
            <span class="${UiClasses.statLabel}">{{ t('dashboard.todayTokens') }}</span>
            <span class="${UiClasses.statValue}">{{ formatNumber(tokens.today) }}</span>
          </div>
          <div class="${UiClasses.statRow} text-xs">
            <span class="${UiClasses.statLabel} whitespace-nowrap">{{ t('dashboard.hitRate') }}</span>
            <div class="flex items-center gap-2 shrink-0">
              <div class="hidden sm:block sm:w-14 h-1.5 bg-gray-200 dark:bg-gray-600 rounded-full overflow-hidden">
                <div class="h-full rounded-full transition-all"
                     :class="tokens.hit_rate > 70 ? 'bg-mint-500' : 'bg-sun-500'"
                     :style="{ width: (tokens.hit_rate || 0) + '%' }"></div>
              </div>
              <span class="${UiClasses.statValue} w-9 text-right">{{ tokens.hit_rate == null ? '—' : tokens.hit_rate.toFixed(0) + '%' }}</span>
            </div>
          </div>
        </stat-card>

        <!-- Sessions Card -->
        <stat-card :label="t('dashboard.totalSessions')" :value="sessions.total ?? '—'"
                   icon="message-square" icon-bg="bg-mint-500/10" icon-class="text-mint-600 dark:text-mint-300">
          <div class="${UiClasses.statRow} text-xs mb-2">
            <span class="${UiClasses.statLabel}">{{ t('dashboard.active') }}</span>
            <span class="font-medium text-mint-600 dark:text-mint-400 tabular-nums">{{ sessions.active ?? '—' }}</span>
          </div>
          <div class="${UiClasses.statRow} text-xs">
            <span class="${UiClasses.statLabel}">{{ t('dashboard.today') }}</span>
            <span class="${UiClasses.statValue}">{{ sessions.updated_today ?? '—' }}</span>
          </div>
        </stat-card>

        <!-- Extensions Card -->
        <stat-card :label="t('dashboard.totalExtensions')" :value="extensions.total ?? '—'"
                   icon="puzzle" icon-bg="bg-sun-500/10" icon-class="text-sun-700 dark:text-sun-300">
          <!-- Wraps instead of squeezing: on a 2-up phone card the three
               status chips are wider than the card, and nowrap turned every
               label into one character per line. -->
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span v-for="(dot, status) in extensionDots" :key="status" class="flex items-center gap-1">
              <span class="w-1.5 h-1.5 rounded-full" :class="dot"></span>
              <span class="${UiClasses.statLabel}">{{ t('dashboard.' + status) }}</span>
              <span class="${UiClasses.statValue}">{{ extensions[status] ?? '—' }}</span>
            </span>
          </div>
        </stat-card>

        <!-- LLM Card -->
        <stat-card :label="t('dashboard.providers')" :value="llmStatus.providers ?? '—'"
                   icon="brain" icon-bg="bg-primary-500/10" icon-class="text-primary-500">
          <div class="${UiClasses.statRow} text-xs mb-2">
            <span class="${UiClasses.statLabel}">{{ t('dashboard.models') }}</span>
            <span class="${UiClasses.statValue}">{{ llmStatus.models ?? '—' }}</span>
          </div>
          <div class="${UiClasses.statRow} model-summary text-xs">
            <span class="${UiClasses.statLabel}">{{ t('dashboard.defaultModel') }}</span>
            <span class="${UiClasses.statValue} min-w-0 text-xs truncate max-w-[140px] text-right" :title="llmStatus.defaultModel || t('dashboard.missing')">{{ llmStatus.defaultModel || t('dashboard.missing') }}</span>
          </div>
        </stat-card>
      </div>

      <button class="metric-switch" :aria-expanded="metricsOpen" @click="metricsOpen=!metricsOpen">
        {{ t(metricsOpen ? 'interface.less' : 'interface.metricDetails') }}
      </button>
      <section class="glass-card trends">
        <div class="trend-controls">
          <button v-for="n in [1,7,30]" :key="n" :aria-pressed="period === n" @click="period=n">
            {{ t('dashboard.' + (n === 1 ? 'todayTokens' : n === 7 ? 'week' : 'month')) }}
          </button>
        </div>
        <figure v-for="chart in charts" :key="chart.key">
          <figcaption :title="chart.key === 'volume' ? t('data.inputTokens') : null">{{ t('dashboard.' + chart.key) }} · {{ t('dashboard.' + (period === 1 ? 'todayTokens' : period === 7 ? 'week' : 'month')) }}
            <strong>{{ chart.summary }}</strong>
          </figcaption>
          <div v-if="chart.points.length" class="trend-bars" :class="chart.key">
            <div v-for="p in chart.points" :key="p.label" :title="p.label + ' · ' + p.text"
                 :aria-label="p.label + ' · ' + p.text" role="img">
              <span v-if="p.height > 0" :style="{height:p.height+'%'}"></span>
            </div>
          </div>
          <div v-else class="trend-bars trend-empty">{{ t(initialLoad ? 'common.loading' : statsFailed ? 'dashboard.failed' : 'dashboard.noRequests') }}</div>
          <div v-if="chart.points.length" class="trend-axis">
            <span>{{ chart.points[0].label }}</span><span>{{ chart.points[chart.points.length-1].label }}</span>
          </div>
        </figure>
      </section>

      <!-- Recent Requests -->
      <section class="${UiClasses.card} p-4">
        <header class="text-sm font-semibold text-gray-900 dark:text-white mb-3 flex items-center gap-2">
          <i data-lucide="activity" class="w-4 h-4 text-gray-500"></i>
          <h2>{{ t('dashboard.recentRequests') }}</h2>
          <button v-if="recentRequests.length > 8" class="work-link" :aria-expanded="expanded" @click="expanded=!expanded">
            {{ t(expanded ? 'dashboard.lessRows' : 'dashboard.moreRows') }}
          </button>
        </header>
        <div v-if="recentRequests.length === 0" class="text-sm ${UiClasses.statLabel} text-center py-8">
          {{ tokens.total != null ? t('dashboard.noRequests') : statsFailed ? t('dashboard.failed') : t(initialLoad ? 'common.loading' : 'dashboard.noRequests') }}
        </div>
        <div v-else class="data-table-scroll" style="--table-min: 620px">
          <table class="data-table">
            <thead>
              <tr>
                <th>{{ t('dashboard.timeLabel') }}</th>
                <th>{{ t('dashboard.agent') }}</th>
                <th>{{ t('dashboard.modelShort') }}</th>
                <th>{{ t('dashboard.session') }}</th>
                <th class="text-right">{{ t('dashboard.hitRate') }}</th>
                <th class="text-right">{{ t('data.inputTokens') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, i) in visibleRequests" :key="i">
                <td :title="r.ts">{{ requestTime(r.ts) }}</td>
                <td class="text-gray-700 dark:text-gray-300">{{ r.agent || '-' }}</td>
                <td class="request-model truncate" :title="r.model">{{ r.model ? r.model.split('/').pop() : '-' }}</td>
                <td class="max-w-[180px] truncate"
                    :title="r.session_title || r.session_id">
                  <router-link v-if="r.session_id" class="work-link" :to="{name:'sessions-detail',params:{id:r.session_id}}">{{ r.session_title || r.session_id }}</router-link>
                  <span v-else>{{ r.session_title || '-' }}</span>
                </td>
                <td class="text-right">
                  <span v-if="r.hit_rate == null" class="text-gray-400 dark:text-gray-500">-</span>
                  <span v-else class="pill" :class="r.hit_rate > 70 ? 'pill-success' : 'pill-warn'">
                    <i :data-lucide="r.hit_rate > 70 ? 'check-circle' : 'alert-circle'" class="w-3 h-3"></i>
                    {{ r.hit_rate.toFixed(0) }}%
                  </span>
                </td>
                <td class="text-right font-mono text-gray-700 dark:text-gray-300"
                    :title="r.estimated ? t('dashboard.estimatedHint') : ''">{{ r.estimated ? '≈' : '' }}{{ formatNumber(r.input_tokens) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  `,

  data() {
    return {
      tokens: {}, sessions: {}, extensions: {}, llmStatus: {},
      extensionDots: { running: 'bg-mint-500', error: 'bg-red-500', disabled: 'bg-gray-300 dark:bg-gray-600' },
      recentRequests: [], expanded: false, period: 7, historyStats: {},
      statsFailed: false, refreshing: false, initialLoad: true, metricsOpen: false,
    };
  },

  mounted() {
    this.loadAll();
    this._refreshTimer = setInterval(this.loadAll, 10000);
    document.addEventListener('visibilitychange', this.loadAll);
  },

  beforeUnmount() {
    clearInterval(this._refreshTimer);
    document.removeEventListener('visibilitychange', this.loadAll);
  },

  computed: {
    visibleRequests() {
      return this.expanded ? this.recentRequests : this.recentRequests.slice(0, 8);
    },
    charts() {
      const d = this.historyStats;
      const hourly = this.period === 1;
      const values = hourly ? d.hourly || [] : (d.daily || []).slice(-this.period);
      const rates = hourly ? d.hourlyRates || [] : (d.dailyRates || []).slice(-this.period);
      const dates = (d.dates || []).slice(-this.period);
      const peak = Math.max(1, ...values);
      const volume = [], rate = [];
      let total = 0, latest = '—';
      values.forEach((value, i) => {
        // Both series use the ledger's server-local calendar, even on a remote client.
        const label = hourly ? String(i).padStart(2, '0') + ':00' : dates[i] || String(i + 1);
        const hit = value > 0 ? rates[i] : null;
        const text = hit == null ? '—' : hit.toFixed(1) + '%';
        total += value;
        if (hit != null) latest = label + ' · ' + text;
        volume.push({ label, text: value.toLocaleString(), height: 100 * value / peak });
        rate.push({ label, text, height: hit });
      });
      return [
        { key: 'volume', points: total ? volume : [], summary: values.length ? this.formatNumber(total) : '—' },
        { key: 'rate', points: total ? rate : [], summary: latest },
      ];
    },
  },

  methods: {
    requestTime(ts) {
      const ms = Date.parse(ts);
      return Number.isFinite(ms) ? dashboardTime.format(ms) : '—';
    },
    formatNumber(num) {
      return num == null ? '—' : window.UiKit.formatNumber(num);
    },

    // Keep only bounded, read-only slices. Comparing the full response would
    // serialize every session/model/provider on each 10s poll.
    update(key, value) {
      if (JSON.stringify(this[key]) !== JSON.stringify(value)) this[key] = Object.freeze(value);
    },

    async poll(type, url, apply, payload = {}) {
      try {
        const { success, data } = await window.BoarAiStore.pollViaWsOrHttp(type, payload, url);
        if (!success || !data) throw new Error('Unavailable');
        apply(data);
        return true;
      } catch (error) {
        console.warn('Failed to load ' + type, error);
        return false;
      }
    },

    async loadAll(manual) {
      if (document.hidden) return;
      if (manual === true) this.refreshing = true;
      if (this._loadAllInFlight) return;
      this._loadAllInFlight = true;
      try {
        const results = await Promise.all([
          // Range narrows unused breakdowns only. Totals, recent requests and
          // the 30-day series are independent of it in monitoring._compute_stats.
          this.poll('monitoring.stats', '/api/monitoring/stats?range=today', d => {
            this.update('tokens', d.tokens || {});
            this.update('sessions', d.sessions || {});
            this.update('recentRequests', (d.recent_requests || []).slice(0, 20));
            this.update('historyStats', {
              daily: d.trend_30d, dailyRates: d.cache_trend_30d,
              hourly: d.trend_today, hourlyRates: d.trend_today_rate,
              dates: (d.daily_activity || []).slice(-30).map(day => day.date.slice(5).replace('-', '/')),
            });
          }, { range: 'today' }),
          this.poll('llm.status', '/api/llm/status', d => this.update('llmStatus', {
            providers: d.total_providers, models: d.available_models?.length, defaultModel: d.default_model,
          })),
          this.poll('extensions.stats', '/api/extensions/stats', d => this.update('extensions', {
            total: d.total_extensions, ...d.status_counts,
          })),
        ]);
        this.statsFailed = results.includes(false);
      } finally {
        this.initialLoad = false;
        this.refreshing = false;
        this._loadAllInFlight = false;
      }
    },
  },
};

window.DashboardPage = DashboardPage;
