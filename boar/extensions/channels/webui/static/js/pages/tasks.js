/**
 * Tasks Page Component - real backend API + schedule + edit support.
 */

// Shared default form factory: single source of truth for create/edit forms.
function defaultForm() {
  return {
    isEdit: false, editTaskId: null, saving: false,
    title: '', description: '', kind: 'ai', script_path: '',
    script_args: '', session_id: '', session_mode: 'once', prompt: '',
    agent_id: '', model_mode: 'default', model: '',
    max_retries: 0, timeout_seconds: 0,
    schedule_type: '', schedule_run_at: '', schedule_interval: '', schedule_cron: '',
    schedule_timezone: 'UTC', execute_now: false,
    original_schedule: null, original_args: null,
    notification: { enabled:false, events:['completed','failed'], content_mode:'summary', targets:[] },
    originalNotice: null,
    reschedule_on_failure: true, max_consecutive_failures: 0, run_immediately: false,
    periodic_mode: 'daily',
    periodic_daily_hour: 9, periodic_daily_minute: 0,
    periodic_ndays_days: 1, periodic_ndays_hour: 0, periodic_ndays_minute: 0, periodic_ndays_second: 0,
    periodic_hourly_minute: 0,
    periodic_nhours_hours: 1, periodic_nhours_minutes: 0,
    periodic_nminutes: 30,
    periodic_weekly_weekday: 1, periodic_weekly_hour: 9, periodic_weekly_minute: 0, periodic_weekly_second: 0,
    periodic_monthly_day: 1, periodic_monthly_hour: 9, periodic_monthly_minute: 0, periodic_monthly_second: 0,
    periodic_nseconds: 60,
  };
}

// Declarative field groups for the periodic-schedule editor: one entry per
// periodic kind (id + i18n labels + typed field descriptors). The create/edit
// modal renders the mode <option> list and the per-mode field grid from this
// single definition via v-for + v-if on formData.periodic_mode, replacing the
// eight hand-written blocks. Labels are i18n keys resolved at render time (so
// language switches still refresh them); every descriptor binds the same
// formData.* field, with the same min/max and number/select semantics, as the
// markup it replaces. Class strings are complete literal tokens (prebuilt
// Tailwind) and are a deliberate variant of UiClasses.input / inputCompact
// (gray-100 chrome, no focus ring) — kept literal, now defined once.
const PERIODIC_FIELD_GROUPS = [
  {
    mode: 'daily',
    modeLabelKey: 'tasks.periodicDaily',
    modeFallback: '每天 (Daily)',
    grid: 'grid grid-cols-2 gap-3',
    fields: [
      { model: 'periodic_daily_hour', type: 'number', min: 0, max: 23, labelKey: 'tasks.hour', fallback: 'Hour' },
      { model: 'periodic_daily_minute', type: 'number', min: 0, max: 59, labelKey: 'tasks.minute', fallback: 'Minute' },
    ],
  },
  {
    mode: 'ndays',
    modeLabelKey: 'tasks.periodicNDays',
    modeFallback: 'N天 (Every N Days)',
    grid: 'grid grid-cols-4 gap-3',
    fields: [
      { model: 'periodic_ndays_days', type: 'number', min: 1, labelKey: 'tasks.days', fallback: 'Days' },
      { model: 'periodic_ndays_hour', type: 'number', min: 0, max: 23, labelKey: 'tasks.hour', fallback: 'Hour' },
      { model: 'periodic_ndays_minute', type: 'number', min: 0, max: 59, labelKey: 'tasks.minute', fallback: 'Min' },
      { model: 'periodic_ndays_second', type: 'number', min: 0, max: 59, labelKey: 'tasks.second', fallback: 'Sec' },
    ],
  },
  {
    mode: 'hourly',
    modeLabelKey: 'tasks.periodicHourly',
    modeFallback: '每小时 (Hourly)',
    grid: '',
    fields: [
      { model: 'periodic_hourly_minute', type: 'number', min: 0, max: 59, labelKey: 'tasks.minute', fallback: 'Minute of Hour' },
    ],
  },
  {
    mode: 'nhours',
    modeLabelKey: 'tasks.periodicNHours',
    modeFallback: 'N小时 (Every N Hours)',
    grid: 'grid grid-cols-2 gap-3',
    fields: [
      { model: 'periodic_nhours_hours', type: 'number', min: 1, labelKey: 'tasks.hours', fallback: 'Hours' },
      { model: 'periodic_nhours_minutes', type: 'number', min: 0, max: 59, labelKey: 'tasks.minutes', fallback: 'Minutes' },
    ],
  },
  {
    mode: 'nminutes',
    modeLabelKey: 'tasks.periodicNMinutes',
    modeFallback: 'N分钟 (Every N Minutes)',
    grid: '',
    fields: [
      { model: 'periodic_nminutes', type: 'number', min: 1, labelKey: 'tasks.minutes', fallback: 'Minutes' },
    ],
  },
  {
    mode: 'weekly',
    modeLabelKey: 'tasks.periodicWeekly',
    modeFallback: '每周 (Weekly)',
    grid: 'grid grid-cols-4 gap-3',
    fields: [
      {
        model: 'periodic_weekly_weekday', type: 'select', labelKey: 'tasks.weekday', fallback: 'Weekday',
        options: [
          { value: 1, labelKey: 'tasks.monday', fallback: 'Mon' },
          { value: 2, labelKey: 'tasks.tuesday', fallback: 'Tue' },
          { value: 3, labelKey: 'tasks.wednesday', fallback: 'Wed' },
          { value: 4, labelKey: 'tasks.thursday', fallback: 'Thu' },
          { value: 5, labelKey: 'tasks.friday', fallback: 'Fri' },
          { value: 6, labelKey: 'tasks.saturday', fallback: 'Sat' },
          { value: 0, labelKey: 'tasks.sunday', fallback: 'Sun' },
        ],
      },
      { model: 'periodic_weekly_hour', type: 'number', min: 0, max: 23, labelKey: 'tasks.hour', fallback: 'Hour' },
      { model: 'periodic_weekly_minute', type: 'number', min: 0, max: 59, labelKey: 'tasks.minute', fallback: 'Min' },
      { model: 'periodic_weekly_second', type: 'number', min: 0, max: 59, labelKey: 'tasks.second', fallback: 'Sec' },
    ],
  },
  {
    mode: 'monthly',
    modeLabelKey: 'tasks.periodicMonthly',
    modeFallback: '每月 (Monthly)',
    grid: 'grid grid-cols-4 gap-3',
    fields: [
      { model: 'periodic_monthly_day', type: 'number', min: 1, max: 31, labelKey: 'tasks.dayOfMonth', fallback: 'Day' },
      { model: 'periodic_monthly_hour', type: 'number', min: 0, max: 23, labelKey: 'tasks.hour', fallback: 'Hour' },
      { model: 'periodic_monthly_minute', type: 'number', min: 0, max: 59, labelKey: 'tasks.minute', fallback: 'Min' },
      { model: 'periodic_monthly_second', type: 'number', min: 0, max: 59, labelKey: 'tasks.second', fallback: 'Sec' },
    ],
  },
  {
    mode: 'nseconds',
    modeLabelKey: 'tasks.periodicNSeconds',
    modeFallback: 'N秒 (Every N Seconds)',
    grid: '',
    fields: [
      { model: 'periodic_nseconds', type: 'number', min: 1, labelKey: 'tasks.seconds', fallback: 'Seconds' },
    ],
  },
];

// A single modal keeps the draft intact while a trial is running.
const ScriptWorkspace = {
  name: 'ScriptWorkspace',
  emits: ['use-script', 'refresh'],
  template: `
    <base-modal :model-value="!!panel" :title="panel==='console' ? t('scripts.console') + ' · ' + job.title : t('scripts.library')"
        icon="terminal" width-class="task-script-dialog" body-class="task-dialog-body" :close-on-backdrop="false" @close="close">
      <div v-if="panel==='editor'" class="task-script-panel">
        <div class="task-script-tools">
          <select class="${UiClasses.input}" :disabled="busy" :value="draft.revision ? draft.name : ''"
              @change="selectFile($event)" :aria-label="t('scripts.library')">
            <option value="">{{ t('scripts.new') }}</option>
            <option v-for="name in names" :key="name" :value="name">{{ name }}</option>
          </select>
          <base-button variant="secondary" icon="plus" :disabled="busy" @click="changeFile('')">{{ t('scripts.new') }}</base-button>
          <base-button variant="secondary" icon="arrow-up-from-line" :disabled="busy" @click="$refs.upload.click()">{{ t('scripts.upload') }}</base-button>
          <input type="file" ref="upload" hidden accept=".py" @change="uploadFile">
        </div>
        <label v-show="!draft.revision" class="task-script-field">
          {{ t('tasks.scriptPath') }}
          <input v-model="draft.name" :disabled="busy || !!draft.revision" class="${UiClasses.input}"
            placeholder="report.py" :aria-label="t('tasks.scriptPath')">
        </label>
        <div class="script-checks">
          <base-button variant="secondary" size="sm" icon="check-circle" :disabled="busy" @click="submit('check')">{{ t('scripts.check') }}</base-button>
          <base-button variant="secondary" size="sm" icon="play" :disabled="busy" @click="submit('test')">{{ t('scripts.test') }}</base-button>
        </div>
        <div class="task-code-frame">
          <div class="task-code-title">
            <i data-lucide="file-code" aria-hidden="true"></i>
            <strong>{{ t('scripts.source') }}</strong>
            <span v-if="draft.source!==original" class="task-unsaved">{{ t('common.unsaved') }}</span>
            <span>{{ lineCount === 1 ? t('interface.oneLine') : t('taskBoard.lines',{count:lineCount}) }}</span>
          </div>
          <div class="task-code-editor">
            <div class="task-line-numbers" aria-hidden="true">
              <div :style="{transform:'translateY(-'+scrollRemainder+'px)'}">{{ lineNumbers }}</div>
            </div>
            <textarea ref="code" v-model="draft.source" @input="check=null" :disabled="busy" @scroll="syncNumbers"
              :aria-label="t('scripts.source')" spellcheck="false" autocapitalize="off" wrap="off"></textarea>
          </div>
        </div>
        <div v-if="check" role="status" class="task-check">
          <span v-if="check.valid" class="task-success"><i data-lucide="check-circle" aria-hidden="true"></i>{{ t('scripts.valid') }}</span>
          <button v-else class="task-failure" @click="goToLine">
            <i data-lucide="alert-circle" aria-hidden="true"></i>{{ t('scripts.invalid',check) }} · {{ check.message }}
          </button>
        </div>
        <label class="task-script-field">
          {{ t('tasks.scriptArgs') }}
          <input v-model="args" :disabled="busy" :aria-label="t('tasks.scriptArgs')" :placeholder="t('tasks.scriptArgsPlaceholder')"
            class="${UiClasses.input}">
        </label>
        <div class="task-script-hints">
          <i data-lucide="info" aria-hidden="true"></i>
          <div>
            <p>{{ t('tasks.scriptDirHint') }} {{ t('scripts.trialHint') }}</p>
            <p>{{ t('scripts.aiHint') }}</p>
          </div>
        </div>
      </div>
      <div v-else-if="panel==='console'" class="task-script-panel">
        <div class="task-script-tools">
          <select :value="selected" @change="watchRun($event.target.value)" :aria-label="t('tasks.runHistory')"
              class="${UiClasses.input}">
            <option value="latest">{{ t('scripts.latest') }}</option>
            <option v-for="r in history.concat(older)" :key="r.run_id" :value="r.run_id">{{ formatRun(r) }}</option>
          </select>
          <base-button v-if="more" variant="secondary" size="sm" @click="loadOlder" :disabled="busy">{{ t('scripts.older') }}</base-button>
          <label><input type="checkbox" v-model="follow"> {{ t('scripts.follow') }}</label>
          <button class="task-icon-btn task-refresh" :title="t('common.refresh')" :aria-label="t('common.refresh')"
            @click="watchRun(selected)"><i data-lucide="refresh-cw" aria-hidden="true"></i></button>
        </div>
        <div v-if="view.run" class="task-run-meta">
          <span class="task-status" :data-status="view.run.status">{{ t('tasks.'+view.run.status) }}</span>
          <time>{{ runTime(view.run) }}</time>
          <span v-if="view.run.exit_code!=null">{{ t('scripts.exitCode') }} {{ view.run.exit_code }}</span>
          <code :title="view.run.run_id">#{{ view.run.run_id.slice(0,8) }}</code>
        </div>
        <p v-if="view.run?.archive_warning" class="task-error" role="alert">{{ t('scripts.warning.'+view.run.archive_warning) }}</p>
        <div v-if="view.run?.error" class="task-error">
          <strong v-if="view.run.diagnosis">
            {{ t('scripts.diagnosis.'+view.run.diagnosis.category) }}
            <span v-if="view.run.diagnosis.line">{{ t('scripts.line',view.run.diagnosis) }}</span>
          </strong>
          <details v-if="view.run.diagnosis && view.log" :key="view.run.run_id">
            <summary>{{ t('taskBoard.errorDetails') }}</summary>
            <code>{{ view.run.error }}</code>
          </details>
          <code v-else>{{ view.run.error }}</code>
        </div>
        <div class="task-code-frame">
          <div class="task-code-title">
            <i data-lucide="terminal" aria-hidden="true"></i>
            <strong>{{ t(view.run?.status==='running'?'taskBoard.output':'tasks.resultOutput') }}</strong>
            <a v-if="view.available" :href="download()" download="console.log"><i data-lucide="download" aria-hidden="true"></i>{{ t('scripts.download') }}</a>
          </div>
          <pre ref="terminal" class="task-terminal" tabindex="0">{{ view.log || view.run?.output_preview || t('scripts.noOutput') }}</pre>
        </div>
        <p v-if="view.tail" class="task-script-hints">{{ t('scripts.tail') }}</p>
        <div v-if="view.files?.length" class="task-run-files">
          <h4>{{ t('tasks.outputFiles') }} ({{ view.files.length }})</h4>
          <a v-for="file in view.files" :key="file.name" :href="download(file.name)" :download="file.name.split('/').pop()">
            <i data-lucide="file-text" aria-hidden="true"></i>
            <span :title="file.name">{{ file.name }}</span>
            <small>{{ file.size.toLocaleString() }} B</small>
            <i data-lucide="download" aria-hidden="true"></i>
          </a>
        </div>
      </div>
      <p v-if="error" role="alert" class="task-script-error">{{ error }}</p>
      <template #footer>
        <div v-if="panel==='editor'" class="task-script-actions">
          <button v-if="draft.revision" class="task-link task-failure" :disabled="busy" @click="remove">
            <i data-lucide="trash-2" aria-hidden="true"></i>{{ t('common.delete') }}
          </button>
          <base-button variant="secondary" size="sm" icon="save" :disabled="busy" @click="submit('save')">{{ t('common.save') }}</base-button>
          <base-button size="sm" icon="plus" :disabled="busy" @click="submit('use')">{{ t('scripts.use') }}</base-button>
        </div>
        <div v-else class="task-script-actions">
          <base-button v-if="selected==='latest' && ['running','queued'].includes(view.task_status)"
            variant="danger" :disabled="busy" @click="stop">{{ t('tasks.cancel') }}</base-button>
          <base-button variant="secondary" @click="close">{{ t(trial?'scripts.back':'common.close') }}</base-button>
        </div>
      </template>
    </base-modal>`,
  data() {
    return {
      panel: '', names: [], draft: {}, original: '', args: '', busy: false, error: '', check: null,
      older: [], more: false, offset: 0, firstLine: 1, scrollRemainder: 0,
      trial: false, job: {}, view: {}, selected: 'latest', history: [], follow: true,
    };
  },
  beforeUnmount() { this.stopWatching(); },
  computed: {
    lineCount() { return 1 + (this.draft.source?.match(/\n/g)?.length || 0); },
    lineNumbers() {
      // Render only a viewport of numbers, even for a 512 KiB script.
      const size = Math.min(60, this.lineCount - this.firstLine + 1);
      return Array.from({length:size}, (_,i)=>this.firstLine+i).join('\n');
    },
  },
  methods: {
    syncNumbers(event) {
      const code = event.target;
      const height = parseFloat(getComputedStyle(code).lineHeight);
      this.firstLine = 1 + Math.floor(code.scrollTop / height);
      this.scrollRemainder = code.scrollTop % height;
    },
    async request(url, method='GET', body) {
      const res = await fetch(url, body ? {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      } : {});
      const json = await res.json();
      if (!json.success) throw Error(json.error?.message || res.statusText);
      return json.data;
    },
    async perform(action) {
      if (this.busy) return;
      this.error = '';
      this.busy = true;
      try { await action(); } catch (err) { this.error = err.message; }
      finally { this.busy = false; }
    },
    reset(draft={name:'',source:''}) {
      this.firstLine = 1;
      this.scrollRemainder = 0;
      if (this.$refs.code) this.$refs.code.scrollTop = 0;
      this.draft = draft;
      this.original = draft.revision ? draft.source : '';
      this.check = null;
      this.args = '';
    },
    async discard() {
      if (this.draft.source === this.original) return true;
      return BoarAiStore.actions.confirm({
        title: this.t('scripts.library'), message: this.t('scripts.discard'), type: 'danger',
      });
    },
    open() {
      this.reset();
      this.panel = 'editor';
      this.perform(async () => { this.names = await this.request('/api/task-scripts'); });
    },
    async close() {
      if (this.busy || (this.panel==='editor' && !await this.discard())) return;
      this.stopWatching();
      this.panel = this.panel==='console' && this.trial ? 'editor' : '';
      this.firstLine = 1;
      this.scrollRemainder = 0;
      this.error = '';
    },
    selectFile(event) {
      const name = event.target.value;
      event.target.value = this.draft.revision ? this.draft.name : '';
      this.changeFile(name);
    },
    changeFile(name) {
      this.perform(async () => {
        if (!await this.discard()) return;
        this.reset(name ? await this.request('/api/task-scripts?name='+encodeURIComponent(name)) : undefined);
      });
    },
    uploadFile(event) {
      const file = event.target.files[0];
      event.target.value = '';
      if (!file) return;
      this.perform(async () => {
        if (!/\.py$/i.test(file.name) || file.size > 524288) throw Error(this.t('scripts.fileLimit'));
        const source = new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
        if (await this.discard()) this.reset({name:file.name, source});
      });
    },
    goToLine() {
      const el = this.$refs.code;
      const start = el.value.split('\n').slice(0,this.check.line-1).reduce((n,s)=>n+s.length+1,0);
      el.focus();
      el.setSelectionRange(start, el.value.indexOf('\n', start) === -1 ? el.value.length : el.value.indexOf('\n', start));
      el.scrollTop = Math.max(0, (this.check.line-3)*parseFloat(getComputedStyle(el).lineHeight));
    },
    remove() {
      this.perform(async () => {
        if (!await BoarAiStore.actions.confirm({
          title: this.t('common.delete'), message: this.t('scripts.remove', this.draft), type:'danger',
        })) return;
        const {name,revision} = this.draft;
        await this.request('/api/task-scripts','DELETE',{name,revision});
        this.names = this.names.filter(x=>x!==name);
        this.reset();
      });
    },
    submit(action) {
      this.perform(async () => {
        const {name, source, revision} = this.draft;
        this.check = await this.request('/api/task-scripts/check','POST',{source});
        if (!this.check.valid || action==='check') return;
        if (action==='test') {
          const job = await this.request('/api/task-scripts/test','POST',{
            name, source, script_args: this.args.trim().split(/\s+/).filter(Boolean),
          });
          this.showRun(job, 'latest', true);
          this.$emit('refresh');
          return;
        }
        if (!revision || source!==this.original) {
          const saved = await this.request('/api/task-scripts', revision ? 'PUT' : 'POST',{name,source,revision});
          this.draft.revision = saved.revision;
          this.original = source;
          if (!this.names.includes(name)) this.names.push(name);
          BoarAiStore.actions.success(this.t('files.saved'));
        }
        if (action==='use') {
          this.panel = '';
          this.$emit('use-script', name, this.args, this.draft.revision);
        }
      });
    },
    showRun(job, selected='latest', trial=false) {
      this.trial = trial;
      this.job = job;
      this.history = [];
      this.older = [];
      this.more = false;
      this.offset = 0;
      this.follow = true;
      this.panel = 'console';
      this.watchRun(selected);
    },
    loadOlder() {
      this.perform(async () => {
        const page = await this.request('/api/tasks/'+this.job.task_id+'/runs?offset='+this.offset);
        this.older.push(...page.runs);
        this.offset += 50;
        this.more = page.more;
      });
    },
    stopWatching() {
      this._watchToken = null;
      clearTimeout(this._poll);
    },
    watchRun(selected) {
      this.stopWatching();
      const token = this._watchToken = Symbol();
      const id = this.job.task_id;
      this.selected = selected;
      this.view = {};
      this.error = '';
      const refreshHistory = () => BoarAiStore.api.getTaskHistory(id).then(res => {
        if (token!==this._watchToken) return;
        this.history = res.run_history.slice().reverse();
        if (!this.offset) this.more = this.history.length >= 50;
      }).catch(()=>{});
      const poll = async () => {
        try {
          const data = await this.request('/api/tasks/'+id+'/runs/'+selected);
          if (token!==this._watchToken) return;
          if (!this.view.run || this.view.run.status!==data.run?.status || this.view.run.run_id!==data.run?.run_id) refreshHistory();
          this.view = data;
          this.$nextTick(()=>{
            const el = this.$refs.terminal;
            if (this.follow && el) el.scrollTop = el.scrollHeight;
          });
          if (selected==='latest' && (['running','queued'].includes(data.task_status) || (!data.run && this.trial && data.task_status==='pending'))) {
            this._poll = setTimeout(poll, 500);
          } else if (this.trial) this.$emit('refresh');
        } catch (err) {
          if (token===this._watchToken) this.error = err.message;
        }
      };
      poll();
    },
    download(file) {
      return '/api/tasks/'+this.job.task_id+'/runs/'+this.view.run.run_id+'/download'+
        (file ? '?file='+encodeURIComponent(file) : '');
    },
    stop() {
      this.perform(async () => { await BoarAiStore.api.cancelTask(this.job.task_id); });
    },
    runTime(run) {
      const time = run.started_at || run.completed_at;
      return time ? new Date(time).toLocaleString() : '';
    },
    formatRun(run) {
      return [this.runTime(run), this.t('tasks.'+run.status)].filter(Boolean).join(' · ');
    },
  },
};

const TasksPage = {
  components: { ScriptWorkspace },
  name: 'TasksPage',
  template: `
<div class="page-shell tasks-page animate-fade-in">
  <header class="task-heading">
    <h1>{{ t('tasks.title') }}</h1>
    <div class="task-heading-actions">
      <base-button variant="secondary" icon="terminal" @click="$refs.scripts.open()">{{ t('scripts.library') }}</base-button>
      <base-button icon="plus" @click="openCreateModal()">{{ t('tasks.createTask') }}</base-button>
    </div>
  </header>

  <div v-if="loadFailed" class="task-load-error" role="alert">
    <i data-lucide="alert-circle" aria-hidden="true"></i>
    {{ t('notifications.loadTasksFailed') }}
    <base-button variant="secondary" size="sm" :loading="loading" @click="loadTasks">{{ t('common.retry') }}</base-button>
  </div>
  <div v-if="loading && !hasLoaded" class="task-placeholder" role="status">
    <i data-lucide="loader-2" class="animate-spin" aria-hidden="true"></i>
    {{ t('common.loading') }}
  </div>

  <section v-else-if="tasks.length" :aria-label="t('taskBoard.list')">
    <div class="task-overview" role="group" :aria-label="t('taskBoard.overview')">
      <button v-for="item in overview" :key="item.value" :data-scope="item.value"
        :aria-pressed="scope===item.value" @click="scope=scope===item.value?'all':item.value">
        <span class="task-symbol"><i :data-lucide="item.icon" aria-hidden="true"></i></span>
        <span>{{ item.label }}</span>
        <strong>{{ item.count.toLocaleString() }}</strong>
      </button>
    </div>

    <div class="task-board" ref="board">
      <div class="task-toolbar">
        <div class="task-types" role="group" :aria-label="t('tasks.taskType')">
          <button v-for="f in kindFilters" :key="f.value" @click="activeKindFilter=f.value"
            :aria-pressed="activeKindFilter===f.value">{{ f.label }}</button>
        </div>
        <div class="task-tools">
          <div class="task-search">
            <i data-lucide="search" aria-hidden="true"></i>
            <input ref="search" type="text" v-model="searchQuery" :placeholder="t('taskBoard.search')"
              :aria-label="t('taskBoard.search')" @keydown.esc="searchQuery=''">
            <button v-if="searchQuery" class="task-icon-btn" @click="searchQuery=''; $refs.search.focus()"
              :aria-label="t('taskBoard.clearSearch')"><i data-lucide="x" aria-hidden="true"></i></button>
          </div>
          <button class="task-icon-btn task-refresh" :title="t('common.refresh')" :aria-label="t('common.refresh')"
            :disabled="loading" @click="loadTasks"><i data-lucide="refresh-cw" aria-hidden="true"></i></button>
        </div>
      </div>

      <div v-if="!filteredTasks.length" class="task-placeholder" role="status">
        <i data-lucide="search-x" aria-hidden="true"></i>
        <h2>{{ t('taskBoard.noMatch') }}</h2>
        <button class="task-link" @click="clearFilters">{{ t('taskBoard.reset') }}</button>
      </div>
      <template v-else>
        <div class="task-grid task-labels" aria-hidden="true">
          <span>{{ t('taskBoard.name') }}</span>
          <span>{{ t('tasks.status') }}</span>
          <span>{{ t('tasks.nextRunAt') }}</span>
          <span>{{ t('taskBoard.runs') }}</span>
          <span>{{ t('taskBoard.actions') }}</span>
        </div>
        <article v-for="task in visibleTasks" :key="task.task_id" class="task-row" :aria-label="task.title">
          <div class="task-grid task-entry" :class="{ 'is-open':detailTaskId===task.task_id }">
            <button class="task-summary" @click="toggleDetail(task)" :aria-expanded="detailTaskId===task.task_id"
              :title="task.title">
              <span class="task-symbol" :data-kind="task.kind" :title="t(task.kind==='ai'?'tasks.aiTask':'tasks.scriptTask')">
                <i :data-lucide="task.kind==='ai'?'bot':'terminal'" aria-hidden="true"></i>
              </span>
              <span class="task-name">
                <strong><i v-if="task.notification?.enabled" data-lucide="send" :title="t('taskNotice.title')"></i>{{ task.title }}</strong>
                <span>
                  <i v-if="task.parent_task_id" data-lucide="git-branch" :title="t('tasks.sub')"></i>
                  {{ task.is_trial ? t('scripts.test') : (task.kind==='script' && task.script_path) || task.description || t(task.kind==='script'?'tasks.scriptTask':'tasks.aiTask') }}
                </span>
              </span>
            </button>
            <div class="task-state">
              <span class="task-status" :data-status="statusKey(task)">{{ statusLabel(task) }}</span>
              <small v-if="task.status==='pending' && needsAttention(task)" class="task-failure">{{ t('taskBoard.lastFailed') }}</small>
              <span v-if="['running','paused'].includes(task.status) && task.progress>0" class="task-progress">
                <progress :value="progressPercent(task)" max="100" :aria-label="t('tasks.progress')"></progress>
                {{ progressPercent(task) }}%
              </span>
            </div>
            <div class="task-next" :title="hasNextRun(task)?formatScheduleTime(task.schedule):null">
              <template v-if="hasNextRun(task)">
                <span v-if="isCurrentSlot(task)">{{ t('taskBoard.afterRun') }}</span>
                <time v-else :datetime="task.schedule.next_run_at">{{ shortTime(task.schedule.next_run_at) }}</time>
                <small>{{ scheduleLabel(task.schedule) }}</small>
              </template>
              <span v-else>{{ t(task.schedule?'taskBoard.noNext':'taskBoard.manual') }}</span>
            </div>
            <div class="task-counts">
              <span v-if="task.success_count" class="task-success">
                <i data-lucide="check-circle" aria-hidden="true"></i>{{ task.success_count }} {{ t('tasks.successCount') }}
              </span>
              <span v-if="task.failure_count" class="task-failure">
                <i data-lucide="x-circle" aria-hidden="true"></i>{{ task.failure_count }} {{ t('tasks.failureCount') }}
              </span>
              <span v-if="!task.success_count && !task.failure_count">{{ t('taskBoard.noResults') }}</span>
            </div>
            <div class="task-controls">
              <button v-if="hasConsole(task)" class="task-link task-console-link" :class="{ 'task-failure':needsAttention(task) }"
                @click="$refs.scripts.showRun(task)">{{ t(needsAttention(task)?'scripts.failure':'scripts.console') }}</button>
              <button v-if="canExecute(task)" @click="executeTask(task)" :disabled="isTaskBusy(task)"
                class="task-icon-btn task-run" :title="t('tasks.run')" :aria-label="t('tasks.run')">
                <i data-lucide="play" aria-hidden="true"></i>
              </button>
              <button v-if="canPause(task)" @click="pauseTask(task)" :disabled="isTaskBusy(task)"
                class="task-icon-btn" :title="t('tasks.pause')" :aria-label="t('tasks.pause')">
                <i data-lucide="pause" aria-hidden="true"></i>
              </button>
              <button v-if="canCancel(task)" @click="cancelTask(task)" :disabled="isTaskBusy(task)"
                class="task-icon-btn task-stop" :title="t('tasks.cancel')" :aria-label="t('tasks.cancel')">
                <i data-lucide="square" aria-hidden="true"></i>
              </button>
              <button v-if="canResume(task)" @click="resumeTask(task)" :disabled="isTaskBusy(task)"
                class="task-icon-btn task-run" :title="t('tasks.resume')" :aria-label="t('tasks.resume')">
                <i data-lucide="play" aria-hidden="true"></i>
              </button>
              <button v-if="!task.is_trial" @click="openEditModal(task)" :disabled="isTaskBusy(task) || canCancel(task)"
                class="task-icon-btn" :title="t(canCancel(task)?'taskBoard.editLocked':'common.edit')"
                :aria-label="t(canCancel(task)?'taskBoard.editLocked':'common.edit')">
                <i data-lucide="pencil" aria-hidden="true"></i>
              </button>
              <button class="task-icon-btn task-expand" @click="toggleDetail(task)" :aria-expanded="detailTaskId===task.task_id"
                :title="t('taskBoard.details')" :aria-label="t('taskBoard.details')">
                <i data-lucide="chevron-down" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <div v-if="detailTaskId===task.task_id" class="task-details">
            <div class="task-detail-head">
              <h3>{{ task.title }}</h3>
              <small v-if="task.notification?.enabled">{{ t('taskNotice.title') }} · {{ task.notification.targets.map(d=>d.channel_name+' / '+d.target_name).join(', ') }}</small>
              <button v-if="task.schedule && ['failed','cancelled'].includes(task.status)" class="task-link"
                @click="reenableTask(task)" :disabled="isTaskBusy(task)">{{ t('tasks.reenable') }}</button>
              <button v-if="canResume(task) && task.schedule" class="task-link"
                @click="executeTask(task)" :disabled="isTaskBusy(task)">{{ t('taskBoard.runNow') }}</button>
              <button class="task-link task-failure" @click="confirmDelete(task)" :disabled="isTaskBusy(task)">
                <i data-lucide="trash-2" aria-hidden="true"></i>{{ t('common.delete') }}
              </button>
            </div>
            <p v-if="task.description">{{ task.description }}</p>
            <dl class="task-facts">
              <div><dt>{{ t('tasks.taskId') }}</dt><dd><code>{{ task.task_id }}</code></dd></div>
              <div><dt>{{ t('tasks.taskType') }}</dt><dd>{{ t(task.kind==='ai'?'tasks.aiTask':'tasks.scriptTask') }}</dd></div>
              <div v-if="task.script_path && !task.is_trial"><dt>{{ t('tasks.scriptPath') }}</dt><dd>{{ task.script_path }}</dd></div>
              <div><dt>{{ t('tasks.maxRetries') }}</dt><dd>{{ task.max_retries }}</dd></div>
              <div><dt>{{ t('tasks.steps') }}</dt><dd>{{ task.steps?.length ?? task.step_count ?? 0 }}</dd></div>
              <div v-if="task.started_at"><dt>{{ t('tasks.startedAt') }}</dt><dd>{{ formatTime(task.started_at) }}</dd></div>
              <div v-if="task.completed_at"><dt>{{ t('tasks.completedAt') }}</dt><dd>{{ formatTime(task.completed_at) }}</dd></div>
              <div v-if="task.schedule">
                <dt>{{ t('tasks.schedule') }}</dt><dd>{{ task.schedule.expression || t('tasks.scheduleOnce') }} · {{ formatScheduleTime(task.schedule) }}</dd>
              </div>
            </dl>
            <p v-if="task.error" class="task-error">{{ task.error }}</p>
            <template v-if="task.result?.output">
              <h4>{{ t('tasks.resultOutput') }}</h4>
              <pre>{{ task.result.output }}</pre>
            </template>
            <template v-if="task.result?.output_files?.length">
              <h4>{{ t('tasks.outputFiles') }}</h4>
              <code v-for="file in task.result.output_files" :key="file">{{ file }}</code>
            </template>
            <div v-if="task.run_history?.length">
              <h4>{{ t('tasks.runHistory') }}</h4>
              <div class="task-history">
                <template v-for="r in task.run_history.slice().reverse()" :key="r.run_id">
                <div class="task-history-item">
                  <span class="task-status" :data-status="r.status">{{ statusLabel(r) }}</span>
                  <time>{{ formatTime(r.completed_at || r.started_at) }}</time>
                  <span class="task-preview" :class="{ 'task-failure':r.error }" :title="r.error || r.output_preview">{{ r.error || r.output_preview }}</span>
                  <button v-if="task.kind==='script'" class="task-link" @click="$refs.scripts.showRun(task,r.run_id)">{{ t('scripts.console') }}</button>
                </div>
                <div v-for="(d,i) in r.deliveries" :key="i" class="task-delivery">
                  <i data-lucide="send"></i>{{ d.channel_name }} / {{ d.target_name }}
                  <span :class="{'task-failure':['failed','unavailable','unknown'].includes(d.status)}">{{ t('taskNotice.'+d.status) }}</span>
                  <time v-if="d.updated_at">{{ formatTime(d.updated_at) }}</time>
                  <button v-if="['failed','unavailable','unknown'].includes(d.status)" class="task-link" @click="retryNotice(task,r,i)">{{ t('taskNotice.retry') }}</button>
                </div>
                </template>
              </div>
            </div>
            <div v-if="task.sub_tasks?.length">
              <h4>{{ t('tasks.subTasks') }} ({{ task.sub_tasks.length }})</h4>
              <div v-for="sub in task.sub_tasks" :key="sub.task_id" class="task-history-item">
                <span class="task-status" :data-status="statusKey(sub)">{{ statusLabel(sub) }}</span>
                <span class="task-preview">{{ sub.title }}</span>
                <button v-if="hasConsole(sub)" class="task-link" @click="$refs.scripts.showRun(sub)">{{ t('scripts.console') }}</button>
              </div>
            </div>
          </div>
        </article>
        <div v-if="pageCount>1" class="task-pages">
          <span>{{ t('taskBoard.total', { count:filteredTasks.length }) }}</span>
          <button class="task-icon-btn task-prev" :disabled="pageNumber===1" @click="goToPage(pageNumber-1)"
            :aria-label="t('taskBoard.previous')"><i data-lucide="chevron-right" aria-hidden="true"></i></button>
          {{ pageNumber }} / {{ pageCount }}
          <button class="task-icon-btn" :disabled="pageNumber===pageCount" @click="goToPage(pageNumber+1)"
            :aria-label="t('taskBoard.next')"><i data-lucide="chevron-right" aria-hidden="true"></i></button>
        </div>
      </template>
    </div>
  </section>

  <section v-else-if="!loadFailed" class="task-board task-empty">
    <button class="task-icon-btn task-refresh" :disabled="loading" @click="loadTasks"
      :aria-label="t('common.refresh')" :title="t('common.refresh')"><i data-lucide="refresh-cw" aria-hidden="true"></i></button>
    <div class="task-illustration" aria-hidden="true">
      <div class="task-sheet">
        <span></span><span></span><span></span>
      </div>
      <span class="task-symbol" data-kind="script"><i data-lucide="terminal"></i></span>
      <span class="task-symbol" data-kind="ai"><i data-lucide="clock"></i></span>
    </div>
    <h2>{{ t('tasks.noTasks') }}</h2>
    <p>{{ t('taskBoard.emptyHint') }}</p>
    <div class="task-starters">
      <button v-for="option in taskKindOptions" :key="option.value" @click="openCreateModal(option.value)">
        <span class="task-symbol" :data-kind="option.value"><i :data-lucide="option.icon" aria-hidden="true"></i></span>
        <span><strong>{{ option.label }}</strong><small>{{ t(option.value==='ai'?'taskBoard.aiHint':'taskBoard.scriptHint') }}</small></span>
        <i data-lucide="chevron-right" aria-hidden="true" class="task-starter-arrow"></i>
      </button>
    </div>
  </section>

  <script-workspace ref="scripts" @refresh="loadTasks" @use-script="useScript"></script-workspace>

  <base-modal :model-value="showModal" :title="formData.isEdit?t('taskBoard.edit'):t('tasks.createNewTask')"
              :icon="formData.isEdit?'pencil':'list-checks'" width-class="task-form-dialog" body-class="task-dialog-body"
              @close="closeModal()">
      <form class="task-form" @submit.prevent="saveTask()">
        <div class="task-choice task-kind-choice" role="group" :aria-label="t('tasks.taskType')">
          <button v-for="opt in taskKindOptions" :key="opt.value" type="button"
            :aria-pressed="formData.kind===opt.value" @click="formData.kind=opt.value">
            <i :data-lucide="opt.icon" aria-hidden="true"></i>{{ opt.label }}
          </button>
        </div>

        <div class="task-field-pair">
          <label>
            <span>{{ t('tasks.taskTitle') }} <b>*</b></span>
            <input type="text" v-model="formData.title" required :placeholder="t('taskBoard.titleHint')"
              class="${UiClasses.input}">
          </label>
          <label>
            <span>{{ t('tasks.description') }}</span>
            <textarea v-model="formData.description" rows="1" :placeholder="t('taskBoard.descriptionHint')"
              class="${UiClasses.input}"></textarea>
          </label>
        </div>
        <label v-if="formData.kind==='ai'">
          <span>{{ t('tasks.prompt') }} <b>*</b>
            <small>{{ t('tasks.characters', {count:formData.prompt?.length||0}) }}</small>
          </span>
          <textarea v-model="formData.prompt" rows="4" required :placeholder="t('tasks.promptPlaceholder')"
            class="${UiClasses.input}"></textarea>
        </label>
        <template v-else>
          <label>
            <span>{{ t('tasks.scriptPath') }} <b>*</b></span>
            <input type="text" list="task-script-list" v-model="formData.script_path" required
              :placeholder="t('tasks.scriptPathPlaceholder')" class="${UiClasses.input}">
            <datalist id="task-script-list">
              <option v-for="name in scriptNames" :key="name" :value="name"></option>
            </datalist>
            <small>{{ t('tasks.scriptDirHint') }}</small>
          </label>
          <label>
            <span>{{ t('tasks.scriptArgs') }}</span>
            <input type="text" v-model="formData.script_args" :placeholder="t('tasks.scriptArgsPlaceholder')"
              class="${UiClasses.input}">
          </label>
        </template>

        <fieldset class="task-schedule">
          <legend>{{ t('tasks.scheduleType') }}</legend>
          <div class="task-choice task-schedule-choice">
            <button v-for="opt in scheduleTypeOptions" :key="opt.value" type="button"
              @click="formData.schedule_type=opt.value" :aria-pressed="formData.schedule_type===opt.value">
              <i :data-lucide="opt.icon" aria-hidden="true"></i>{{ opt.label }}
            </button>
          </div>
          <div v-if="formData.schedule_type==='once'">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{{ t('tasks.runAt') }} *</label>
            <input type="datetime-local" v-model="formData.schedule_run_at" :min="getMinDateTime()"
              class="${UiClasses.input}">
          </div>

          <div v-if="formData.schedule_type==='periodic'">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">{{ t('tasks.periodicMode') || 'Periodic Mode' }} *</label>
            <select v-model="formData.periodic_mode"
              class="${UiClasses.input} mb-3">
              <option v-for="group in periodicFieldGroups" :key="group.mode" :value="group.mode">{{ t(group.modeLabelKey) || group.modeFallback }}</option>
            </select>

            <template v-for="group in periodicFieldGroups" :key="group.mode">
              <div v-if="formData.periodic_mode===group.mode" class="task-periodic-fields" :class="group.grid">
                <div v-for="field in group.fields" :key="field.model">
                  <label class="block text-xs text-gray-600 dark:text-gray-400 mb-1">{{ t(field.labelKey) || field.fallback }}</label>
                  <input v-if="field.type==='number'" type="number" v-model.number="formData[field.model]"
                    :min="field.min" :max="field.max"
                    class="w-full px-3 py-2 text-sm bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg">
                  <select v-else v-model.number="formData[field.model]"
                    class="w-full px-3 py-2 text-sm bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg">
                    <option v-for="opt in field.options" :key="opt.value" :value="opt.value">{{ t(opt.labelKey) || opt.fallback }}</option>
                  </select>
                </div>
              </div>
            </template>
          </div>

          <div v-if="formData.schedule_type==='interval'">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{{ t('tasks.scheduleInterval') }} *</label>
            <input type="text" v-model="formData.schedule_interval" :placeholder="t('tasks.intervalPlaceholder')" @input="validateIntervalInput"
              :class="intervalValid===false?'border-red-500 focus:ring-red-500':''"
              class="${UiClasses.input}">
            <p class="text-xs mt-1" :class="intervalValid===false?'text-red-500':'text-gray-400'">{{ t('tasks.intervalExamples') }}</p>
          </div>
          <div v-if="formData.schedule_type==='cron'">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{{ t('tasks.cronLabel') }} *</label>
            <input type="text" v-model="formData.schedule_cron" :placeholder="t('tasks.cronPlaceholder')" @input="validateCronInput"
              :class="cronValid===false?'border-red-500 focus:ring-red-500':''"
              class="${UiClasses.input}">
            <p class="text-xs text-gray-400 mt-1">{{ t('tasks.cronHint') }}</p>
            <div class="mt-3 p-3 bg-gray-50 dark:bg-gray-750 rounded-lg">
              <div class="${UiClasses.label} mb-2">{{ t('tasks.cronExamples') }}</div>
              <div class="space-y-1">
                <div v-for="(ex,i) in cronExamples" :key="i" class="flex items-center justify-between text-xs">
                  <span class="text-gray-600 dark:text-gray-400">{{ ex.label }}</span>
                  <button type="button" @click="formData.schedule_cron=ex.value; validateCronInput()"
                    class="px-2 py-1 text-primary hover:bg-primary/10 rounded">{{ t('tasks.useExample') }}</button>
                </div>
              </div>
            </div>
          </div>
          <div v-if="formData.schedule_type">
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{{ t('tasks.timezone') }}</label>
            <select v-model="formData.schedule_timezone"
              class="${UiClasses.input}">
              <option value="UTC">UTC (GMT+0)</option>
              <option value="Asia/Shanghai">Asia/Shanghai (GMT+8)</option>
              <option value="Asia/Tokyo">Asia/Tokyo (GMT+9)</option>
              <option value="Europe/London">Europe/London (GMT+0/+1)</option>
              <option value="America/New_York">America/New_York (EST/EDT)</option>
              <option value="America/Los_Angeles">America/Los_Angeles (PST/PDT)</option>
            </select>
          </div>
          <div v-if="formData.schedule_type && schedulePreview" class="p-3 bg-primary-50 dark:bg-primary-900/20 rounded-lg border border-primary-200 dark:border-primary-800">
            <div class="text-xs font-medium text-primary-700 dark:text-primary-300 mb-1">{{ t('tasks.schedulePreview') }}</div>
            <div class="text-sm text-primary-600 dark:text-primary-400">{{ schedulePreview }}<span v-if="formData.schedule_type !== 'once'"> · {{ formData.schedule_timezone }}</span></div>
            <p v-if="previewTime" role="status" class="text-sm mt-1">
              {{ previewTime === 'unavailable' ? t('interface.noPreview') : t('tasks.nextRunAt') + ' · ' + previewTime.replace('T', ' ') + ' ' + formData.schedule_timezone }}
            </p>
            <p v-if="['periodic','interval'].includes(formData.schedule_type)" class="text-xs mt-1">{{ t('interface.' + formData.schedule_type) }}</p>
          </div>
          <div v-if="formData.schedule_type && formData.schedule_type!=='once'" class="task-schedule-options">
            <label><input type="checkbox" v-model="formData.reschedule_on_failure"> {{ t('tasks.rescheduleOnFailure') }}</label>
            <label v-if="formData.schedule_type==='interval'||formData.schedule_type==='periodic'">
              <input type="checkbox" v-model="formData.run_immediately"> {{ t('tasks.runImmediately') }}
            </label>
            <label v-if="formData.reschedule_on_failure">{{ t('tasks.maxConsecutiveFailures') }}
              <input type="number" min="0" v-model.number="formData.max_consecutive_failures" class="${UiClasses.inputCompact}">
            </label>
          </div>
        </fieldset>
        <section class="task-notices">
          <label class="task-option-line task-notice-switch"><input type="checkbox" v-model="formData.notification.enabled">
            {{ t('taskNotice.title') }}
          </label>
          <template v-if="formData.notification.enabled">
            <div class="task-schedule-options">
              <label v-for="ev in ['completed','failed','cancelled']" :key="ev">
                <input type="checkbox" v-model="formData.notification.events" :value="ev">{{ t('taskNotice.on_'+ev) }}
              </label>
            </div>
            <label>{{ t('taskNotice.content') }}
              <select class="${UiClasses.input}" v-model="formData.notification.content_mode">
                <option v-for="m in ['status','summary','full']" :key="m" :value="m">{{ t('taskNotice.'+m) }}</option>
              </select>
            </label>
            <small v-if="formData.notification.content_mode==='full'">{{ t('taskNotice.privacy') }}</small>
            <div class="task-option-line task-notice-heading">
              <strong>{{ t('taskNotice.targets') }}</strong>
              <a class="task-link" href="#/extensions" target="_blank" rel="noopener">{{ t('taskNotice.manage') }}</a>
              <button type="button" class="task-link" @click="loadTargets" :disabled="loadingTargets">
                <i data-lucide="refresh-cw" aria-hidden="true"></i>{{ t(loadingTargets?'taskNotice.loading':'files.refresh') }}
              </button>
            </div>
            <div v-if="noticeError" role="alert" class="task-failure">{{ t('taskNotice.'+noticeError) }}</div>
            <small v-else-if="!loadingTargets && !noticeGroups.length">{{ t('taskNotice.noChannels') }}</small>
            <div v-for="group in noticeGroups" :key="group.source_id" class="task-notice-channel"
                 :aria-busy="loadingTargets">
              <div class="task-notice-channel-head">
                <strong>{{ group.channel_name }}</strong>
                <span v-if="group.channel_name!==group.source_id" class="task-notice-source">{{ group.source_id }}</span>
                <span class="task-notice-status" :data-state="group.status">{{ t('taskNotice.'+group.status) }}</span>
              </div>
              <small v-if="group.status==='empty'">{{ t(group.has_history?'taskNotice.historyHint':'taskNotice.emptyHint') }}</small>
              <small v-else-if="group.status==='unconfigured'">{{ t('taskNotice.configHint') }}</small>
              <small v-else-if="group.status==='inactive' || group.status==='loadError'">{{ t('taskNotice.manageHint') }}</small>
              <small v-else-if="group.status==='unsupported'">{{ t('taskNotice.unsupportedHint') }}</small>
              <small v-else-if="['error','timeout','partial'].includes(group.status)">{{ t('taskNotice.retryHint') }}</small>
              <div v-for="d in group.rows" :key="noticeKey(d)" class="task-destination">
                <label><input type="checkbox" :checked="hasTarget(d)" @change="selectTarget(d,$event.target.checked)"
                         :disabled="loadingTargets || (d.offline && !hasTarget(d))">
                  <span>{{ d.target_name }}<small v-if="d.target_name!==d.target_id" class="task-notice-id">{{ d.target_id }}</small></span>
                </label>
                <small v-if="d.recent && !d.offline">{{ t('taskNotice.history') }}</small>
                <span v-if="d.offline" class="task-failure">{{ t('taskNotice.remove') }}</span>
                <button v-else type="button" class="task-link" @click="testNotice(d)" :disabled="loadingTargets || !!testingTarget">{{ t('taskNotice.test') }}</button>
              </div>
            </div>
            <small v-if="!formData.notification.events.length || !formData.notification.targets.length || formData.notification.targets.length>20">{{ t('taskNotice.select') }}</small>
          </template>
        </section>
        <details class="task-advanced">
          <summary>
            <i data-lucide="settings-2" aria-hidden="true"></i>{{ t('taskBoard.options') }}
            <small>{{ t(formData.kind==='ai'?'taskBoard.aiOptions':'taskBoard.scriptOptions') }}</small>
            <span class="task-advanced-chevron"><i data-lucide="chevron-down" aria-hidden="true"></i></span>
          </summary>
          <div class="task-advanced-fields">
            <template v-if="formData.kind==='ai'">
              <label>
                <span>{{ t('agents.executor') }}</span>
                <select v-model="formData.agent_id" class="${UiClasses.input}">
                  <option value="">{{ t('agents.inherit') }}</option>
                  <option v-for="a in teamRoles" :key="a.name" :value="a.name">{{ a.name }}</option>
                </select>
              </label>
              <div>
                <div class="task-option-line">
                  <span>{{ t('tasks.model') }}</span>
                  <segmented-control :model-value="formData.model_mode" :options="modelModeOptions"
                    @update:model-value="setModelMode($event)"></segmented-control>
                </div>
                <select v-if="formData.model_mode==='specify'" v-model="formData.model" :aria-label="t('tasks.model')"
                  class="${UiClasses.input}">
                  <option value="">{{ t('tasks.selectModel') }}</option>
                  <option v-if="availableModels.length===0 && loadingModels" disabled>{{ t('common.loading') }}</option>
                  <option v-for="m in availableModels" :key="m.id || m.name" :value="m.id || m.name">
                    {{ m.name || m.id }}
                  </option>
                </select>
                <small v-else>{{ t('tasks.modelDefaultHint') }}</small>
              </div>
              <div>
                <div class="task-option-line">
                  <span>{{ t('tasks.sessionMode') }}</span>
                  <segmented-control :model-value="formData.session_mode" :options="sessionModeOptions"
                    @update:model-value="setSessionMode($event)"></segmented-control>
                </div>
                <select v-if="formData.session_mode==='manual'" v-model="formData.session_id" :aria-label="t('tasks.sessionId')"
                    class="${UiClasses.input}">
                  <option value="">{{ t('tasks.selectSession') }}</option>
                  <option v-if="loadingSessions" disabled>{{ t('common.loading') }}</option>
                  <option v-for="sess in sessions" :key="sess.session_id" :value="sess.session_id">
                    {{ sess.title || sess.session_id.slice(0,8) }} · {{ formatSessionTime(sess.updated_at) }}
                  </option>
                </select>
                <small>{{ t(formData.session_mode==='once'?'tasks.sessionModeOnceHint':
                  formData.session_mode==='always'?'tasks.sessionModeAlwaysHint':'tasks.sessionModeManualHint') }}</small>
              </div>
            </template>
            <div class="task-field-pair">
              <label>
                <span>{{ t('tasks.maxRetries') }}</span>
                <input type="number" min="0" max="10" v-model.number="formData.max_retries" class="${UiClasses.input}">
                <small>{{ t('tasks.retryHint') }}</small>
              </label>
              <label>
                <span>{{ t('tasks.timeoutSeconds') }}</span>
                <input type="number" min="0" v-model.number="formData.timeout_seconds" :placeholder="t('tasks.timeoutPlaceholder')"
                  class="${UiClasses.input}">
                <small>{{ t('tasks.timeoutHint') }}</small>
              </label>
            </div>
          </div>
        </details>
      </form>
      <template #footer>
        <div class="flex justify-end gap-3">
          <base-button variant="secondary" @click="closeModal()">{{ t('common.cancel') }}</base-button>
          <base-button variant="primary" :loading="formData.saving" :disabled="!canSubmit" @click="saveTask()">
            {{ t('common.save') }}
          </base-button>
        </div>
      </template>
    </base-modal>
</div>
  `,

  data() {
    return {
      loading: true,
      hasLoaded: false,
      loadFailed: false,
      scope: 'all',
      pageSize: 25,
      pageNumber: 1,
      showModal: false, previewTime: '',
      searchQuery: '',
      activeKindFilter: 'all',
      detailTaskId: null,
      noticeTargets: [], noticeChannels: [], noticeError: '', loadingTargets:false, testingTarget:null,
      tasks: [],
      scriptNames: [],
      sessions: [],
      loadingSessions: false,
      intervalValid: null,
      cronValid: null,
      availableModels: [],
      loadingModels: false,
      formData: defaultForm(), teamRoles: [],
      busyTaskIds: {},
      // Static descriptor table for the periodic editor (shared by the modal's
      // option list and its v-for field groups).
      periodicFieldGroups: PERIODIC_FIELD_GROUPS,
    };
  },

  watch: {
    previewRequest(value) {
      clearTimeout(this._previewTimer);
      this._previewController?.abort();
      this.previewTime = '';
      if (!value) return;
      const schedule = JSON.parse(value);
      if (this.sameSchedule(schedule, this.formData.original_schedule)) {
        this.previewTime = this.formData.original_schedule.next_run_at || '';
        return;
      }
      const controller = new AbortController();
      this._previewController = controller;
      this._previewTimer = setTimeout(async () => {
        try {
          const response = await fetch('/api/tasks/schedule-preview', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: value, signal: controller.signal,
          });
          const result = await response.json();
          if (!controller.signal.aborted) this.previewTime = result.data?.next_run_at || 'unavailable';
        } catch {
          if (!controller.signal.aborted) this.previewTime = 'unavailable';
        }
      }, 350);
    },
    searchQuery() { this.pageNumber = 1; },
    scope() { this.pageNumber = 1; },
    activeKindFilter() { this.pageNumber = 1; },
    pageCount(count) { if (this.pageNumber>count) this.pageNumber = count; },
    visibleTasks(tasks) {
      if (this.detailTaskId && !tasks.some(t=>t.task_id===this.detailTaskId)) this.detailTaskId = null;
    },
    noticesOpen(open) {
      if (open) this.loadTargets();
      else {
        this._targetRequest = null;
        this._noticeController?.abort();
        this.loadingTargets = false;
        this.noticeChannels = [];
        this.noticeTargets = [];
        this.noticeError = '';
      }
    },
    showModal(open) {
      if (open) this.$refs.scripts.request('/api/task-scripts').then(names=>{ this.scriptNames=names; })
        .catch(e=>BoarAiStore.actions.error(e.message));
    },
  },

  computed: {
    // Derived labels live in one place each: t() reads the reactive
    // currentLanguage (I18nMixin), so these recompute on language change —
    // no re-init/rebind arrays needed.
    kindFilters() {
      return [
        {value:'all',label:this.t('tasks.all')},
        {value:'ai',label:this.t('tasks.aiTask')},
        {value:'script',label:this.t('tasks.scriptTask')},
      ];
    },
    cronExamples() {
      return [
        { label: this.t('tasks.cronExample1'), value: '0 9 * * *' },
        { label: this.t('tasks.cronExample2'), value: '0 18 * * 1-5' },
        { label: this.t('tasks.cronExample3'), value: '*/5 * * * *' },
        { label: this.t('tasks.cronExample4'), value: '0 9 * * 1' },
      ];
    },
    taskKindOptions() {
      return [
        { value: 'ai', label: this.t('tasks.aiTask'), icon: 'bot' },
        { value: 'script', label: this.t('tasks.scriptTask'), icon: 'terminal' },
      ];
    },
    modelModeOptions() {
      return [
        { value: 'default', label: this.t('tasks.modelDefault') },
        { value: 'specify', label: this.t('tasks.modelSpecify') },
      ];
    },
    sessionModeOptions() {
      return [
        { value: 'once', label: this.t('tasks.sessionModeOnce') || 'Bind Once' },
        { value: 'always', label: this.t('tasks.sessionModeAlways') || 'Always New' },
        { value: 'manual', label: this.t('tasks.sessionModeManual') || 'Select' },
      ];
    },
    scheduleTypeOptions() {
      return [
        { value: '', label: this.t('tasks.noSchedule'), icon: 'ban' },
        { value: 'once', label: this.t('tasks.scheduleOnce'), icon: 'clock' },
        { value: 'periodic', label: this.t('tasks.schedulePeriodic') || 'Periodic', icon: 'repeat' },
        { value: 'interval', label: this.t('tasks.scheduleInterval') || 'Interval', icon: 'timer' },
        { value: 'cron', label: this.t('tasks.scheduleCron'), icon: 'calendar' },
      ];
    },
    overview() {
      return [
        { value:'all', icon:'layers', label:this.t('taskBoard.all'), count:this.tasks.length },
        { value:'running', icon:'activity', label:this.t('tasks.running'), count:this.tasks.filter(t=>t.status==='running').length },
        { value:'scheduled', icon:'calendar', label:this.t('taskBoard.scheduled'), count:this.tasks.filter(this.hasNextRun).length },
        { value:'attention', icon:'alert-circle', label:this.t('taskBoard.attention'), count:this.tasks.filter(this.needsAttention).length },
      ];
    },
    filteredTasks() {
      const query = this.searchQuery.trim().toLowerCase();
      return this.tasks.filter(task => {
        if (this.activeKindFilter!=='all' && task.kind!==this.activeKindFilter) return false;
        if (this.scope==='running' && task.status!=='running') return false;
        if (this.scope==='scheduled' && !this.hasNextRun(task)) return false;
        if (this.scope==='attention' && !this.needsAttention(task)) return false;
        return !query || [task.title, task.description, task.script_path].some(v=>v?.toLowerCase().includes(query));
      });
    },
    pageCount() { return Math.max(1, Math.ceil(this.filteredTasks.length / this.pageSize)); },
    visibleTasks() {
      const start = (this.pageNumber - 1) * this.pageSize;
      return this.filteredTasks.slice(start, start + this.pageSize);
    },
    noticesOpen() { return this.showModal && this.formData.notification.enabled; },
    noticeGroups() {
      const groups = new Map(this.noticeChannels.map(c=>[c.source_id, {...c, rows:[]}]));
      const known = new Set(this.noticeTargets.map(this.noticeKey));
      const add = (target, offline) => {
        const id = target.source_id;
        if (!groups.has(id)) {
          // Older servers returned only targets. Keep existing selections removable too.
          groups.set(id, {source_id:id, channel_name:target.channel_name || id,
            status:offline?'unavailable':'ready', rows:[]});
        }
        groups.get(id).rows.push({...target, offline});
      };
      this.noticeTargets.forEach(d=>add(d,false));
      for (const d of this.formData.notification.targets) {
        if (!known.has(this.noticeKey(d))) add(d,true);
      }
      return [...groups.values()];
    },
    canSubmit() {
      const n = this.formData.notification;
      if (n.enabled && (!n.events.length || !n.targets.length || n.targets.length>20)) return false;
      if (n.enabled && JSON.stringify(n)!==this.formData.originalNotice &&
          (this.loadingTargets || this.noticeError || this.noticeGroups.some(g=>g.rows.some(d=>d.offline)))) return false;
      if (!this.formData.title?.trim()) return false;
      if (this.formData.kind === 'ai' && !this.formData.prompt?.trim()) return false;
      if (this.formData.kind === 'script' && !this.formData.script_path?.trim()) return false;
      if (this.formData.schedule_type === 'once' && !this.formData.schedule_run_at) return false;
      if (this.formData.schedule_type === 'periodic' && !this.formData.periodic_mode) return false;
      if (this.formData.schedule_type === 'interval' && !this.validateInterval(this.formData.schedule_interval)) return false;
      if (this.formData.schedule_type === 'cron' && !this.validateCron(this.formData.schedule_cron)) return false;
      return true;
    },
    previewRequest() {
      if (!this.showModal || !this.schedulePreview || this.formData.schedule_type === 'once') return '';
      const schedule = this.buildSchedulePayload();
      return schedule ? JSON.stringify(schedule) : '';
    },
    schedulePreview() {
      const t = this.formData.schedule_type;
      const fmt = (v) => String(v).padStart(2, '0');
      if (t === 'once' && this.formData.schedule_run_at) {
        return `${this.t('tasks.willRunAt')}: ${this.formData.schedule_run_at.replace('T', ' ')} (${this.formData.schedule_timezone})`;
      }
      if (t === 'periodic') {
        const mode = this.formData.periodic_mode;
        if (mode === 'daily') {
          return `${this.t('tasks.periodicDaily')}: ${fmt(this.formData.periodic_daily_hour)}:${fmt(this.formData.periodic_daily_minute)}`;
        }
        if (mode === 'ndays') {
          return this.t('tasks.previewEveryNDays', {
            d: this.formData.periodic_ndays_days,
            h: this.formData.periodic_ndays_hour,
            m: this.formData.periodic_ndays_minute,
            s: this.formData.periodic_ndays_second,
          });
        }
        if (mode === 'hourly') {
          return `${this.t('tasks.periodicHourly')}: ${this.t('tasks.previewMinute', { value: this.formData.periodic_hourly_minute })}`;
        }
        if (mode === 'nhours') {
          return this.t('tasks.previewEveryNHours', {
            h: this.formData.periodic_nhours_hours,
            m: this.formData.periodic_nhours_minutes,
          });
        }
        if (mode === 'nminutes') {
          return this.t('tasks.previewEveryNMinutes', { value: this.formData.periodic_nminutes });
        }
        if (mode === 'weekly') {
          const dayKey = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][this.formData.periodic_weekly_weekday] || 'sunday';
          return `${this.t('tasks.periodicWeekly')}: ${this.t('tasks.weekday' + dayKey.charAt(0).toUpperCase() + dayKey.slice(1))} ${fmt(this.formData.periodic_weekly_hour)}:${fmt(this.formData.periodic_weekly_minute)}:${fmt(this.formData.periodic_weekly_second)}`;
        }
        if (mode === 'monthly') {
          return `${this.t('tasks.periodicMonthly')}: ${this.t('tasks.previewDay', { value: this.formData.periodic_monthly_day })} ${fmt(this.formData.periodic_monthly_hour)}:${fmt(this.formData.periodic_monthly_minute)}:${fmt(this.formData.periodic_monthly_second)}`;
        }
        if (mode === 'nseconds') {
          return this.t('tasks.previewEveryNSeconds', { value: this.formData.periodic_nseconds });
        }
      }
      if (t === 'interval' && this.formData.schedule_interval) {
        return `${this.t('tasks.scheduleInterval')}: ${this.formData.schedule_interval}`;
      }
      if (t === 'cron' && this.formData.schedule_cron) {
        return this.t('tasks.previewCron', { expr: this.formData.schedule_cron });
      }
      return null;
    }
  },

  mounted() {
    this.loadTasks();
    fetch('/api/agents?summary=1').then(r=>r.json()).then(r=>{ this.teamRoles=r.data?.agents || []; }).catch(()=>{});
    // Listen for real-time task events via WebSocket (debounced)
    this._onTaskEventStore = (eventType, payload) => {
      if (this._isDestroyed) return;
      if (this._taskRefreshTimer) return;
      this._taskRefreshTimer = setTimeout(() => {
        this._taskRefreshTimer = null;
        if (this._isDestroyed) return;
        if (this.loading) this._refreshPending = true;
        else this.loadTasks();
      }, 1000);
    };
    BoarAiStore._onTaskEvent = this._onTaskEventStore;
  },
  // Icons hydrate automatically via app.js MutationObserver (childList + attr).
  beforeUnmount() {
    clearTimeout(this._previewTimer);
    this._previewController?.abort();
    this._isDestroyed = true;
    this._targetRequest = null;
    this._noticeController?.abort();
    if (this._taskRefreshTimer) clearTimeout(this._taskRefreshTimer);
    if (BoarAiStore._onTaskEvent === this._onTaskEventStore) {
      BoarAiStore._onTaskEvent = null;
    }
  },

  methods: {
    noticeKey(d) { return JSON.stringify([d.source_id,d.target_id,d.binding]); },
    hasTarget(d) { return this.formData.notification.targets.some(x=>this.noticeKey(x)===this.noticeKey(d)); },
    selectTarget(d,checked) {
      const cfg = this.formData.notification;
      cfg.targets = cfg.targets.filter(x=>this.noticeKey(x)!==this.noticeKey(d));
      if (checked && !d.offline) cfg.targets.push({
        source_id:d.source_id, target_id:d.target_id, binding:d.binding,
        target_name:d.target_name, channel_name:d.channel_name,
      });
    },
    async loadTargets() {
      const req = this._targetRequest = Symbol();
      this.loadingTargets = true;
      this.noticeError = '';
      this._noticeController?.abort();
      const controller = this._noticeController = new AbortController();
      const timer = setTimeout(()=>controller.abort(), 12000);
      try {
        const response = await fetch('/api/notifications/targets', {cache:'no-store', signal:controller.signal});
        if (req!==this._targetRequest) return;
        if (response.status===404) { this.noticeError='oldServer'; return; }
        if (!response.ok) throw Error();
        const result = await response.json();
        if (req!==this._targetRequest) return;
        if (!result.success || !Array.isArray(result.data?.targets)) throw Error();
        if (result.data.channels != null && !Array.isArray(result.data.channels)) throw Error();
        if (!result.data.channels && !result.data.targets.length) { this.noticeError='legacy'; return; }
        this.noticeChannels = result.data.channels || [];
        this.noticeTargets = result.data.targets;
      } catch {
        if (req===this._targetRequest) this.noticeError='loadFailed';
      } finally {
        clearTimeout(timer);
        if (req===this._targetRequest) {
          this._noticeController = null;
          if (this.noticeError) { this.noticeChannels=[]; this.noticeTargets=[]; }
          this.loadingTargets=false;
        }
      }
    },
    async testNotice(target) {
      if (this.testingTarget) return;
      this.testingTarget = target;
      try {
        const r = await ScriptWorkspace.methods.request('/api/notifications/test','POST',{target});
        BoarAiStore.actions[r.status==='sent'?'success':'error'](this.t('taskNotice.'+r.status));
      } catch(e) { BoarAiStore.actions.error(e.message); }
      finally { this.testingTarget=null; }
    },
    async retryNotice(task,run,index) {
      if (run.deliveries[index].status==='unknown' && !window.confirm(this.t('taskNotice.confirm'))) return;
      try {
        await ScriptWorkspace.methods.request('/api/tasks/'+task.task_id+'/runs/'+run.run_id+'/retry-notification','POST',{index});
        await this.loadDetail(task);
      } catch(e) { BoarAiStore.actions.error(e.message); }
    },
    wallTime(zone) {
      // Unknown server-local time and unsupported time zones cannot be compared
      // with the browser clock. Leave validation to the scheduler in that case.
      if (!zone || zone.toLowerCase()==='local') return '';
      try {
        return new Intl.DateTimeFormat('sv-SE', {
          timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle:'h23',
        }).format(new Date()).replace(' ', 'T');
      } catch { return ''; }
    },
    getMinDateTime() { return this.wallTime(this.formData.schedule_timezone).slice(0,16); },

    validateInterval(expr) {
      if (!expr || !String(expr).trim()) return false;
      return /^[1-9]\d*\s*(s|m|min|h|hr|d|day)s?$/i.test(String(expr).trim());
    },

    validateCron(expr) {
      if (!expr || !String(expr).trim()) return false;
      const parts = String(expr).trim().split(/\s+/);
      return parts.length === 5 || parts.length === 6;
    },

    validateIntervalInput() {
      const v = this.formData.schedule_interval;
      this.intervalValid = !v ? null : this.validateInterval(v);
    },

    validateCronInput() {
      const v = this.formData.schedule_cron;
      this.cronValid = !v ? null : this.validateCron(v);
    },

    sameSchedule(schedule, previous) {
      return schedule && previous && schedule.type === previous.type &&
          schedule.timezone === (previous.timezone || 'UTC') &&
          (schedule.type === 'once'
            ? schedule.next_run_at.slice(0, 16) === previous.next_run_at?.slice(0, 16)
            : schedule.expression === previous.expression) &&
          schedule.run_immediately === !!previous.run_immediately &&
          schedule.reschedule_on_failure === (previous.reschedule_on_failure !== false) &&
          schedule.max_consecutive_failures === (previous.max_consecutive_failures || 0);
    },

    buildSchedulePayload() {
      const tz = this.formData.schedule_timezone || 'UTC';
      const extras = {
        reschedule_on_failure: this.formData.reschedule_on_failure,
        max_consecutive_failures: Number(this.formData.max_consecutive_failures) || 0,
        run_immediately: this.formData.run_immediately,
      };
      if (this.formData.schedule_type === 'once' && this.formData.schedule_run_at) {
        return {
          type: 'once',
          next_run_at: `${this.formData.schedule_run_at}:00`,
          timezone: tz,
          ...extras,
        };
      }
      if (this.formData.schedule_type === 'periodic') {
        const mode = this.formData.periodic_mode;
        let expr = '';
        if (mode === 'daily') {
          expr = `1d@${this.formData.periodic_daily_hour}:${this.formData.periodic_daily_minute}`;
        } else if (mode === 'ndays') {
          const d = this.formData.periodic_ndays_days;
          const h = this.formData.periodic_ndays_hour;
          const m = this.formData.periodic_ndays_minute;
          const s = this.formData.periodic_ndays_second;
          const totalSeconds = d * 86400 + h * 3600 + m * 60 + s;
          expr = `${totalSeconds}s`;
        } else if (mode === 'hourly') {
          expr = `1h@${this.formData.periodic_hourly_minute}`;
        } else if (mode === 'nhours') {
          const totalMinutes = this.formData.periodic_nhours_hours * 60 + this.formData.periodic_nhours_minutes;
          expr = `${totalMinutes}m`;
        } else if (mode === 'nminutes') {
          expr = `${this.formData.periodic_nminutes}m`;
        } else if (mode === 'weekly') {
          expr = `1w@${this.formData.periodic_weekly_weekday}:${this.formData.periodic_weekly_hour}:${this.formData.periodic_weekly_minute}:${this.formData.periodic_weekly_second}`;
        } else if (mode === 'monthly') {
          expr = `1M@${this.formData.periodic_monthly_day}:${this.formData.periodic_monthly_hour}:${this.formData.periodic_monthly_minute}:${this.formData.periodic_monthly_second}`;
        } else if (mode === 'nseconds') {
          expr = `${this.formData.periodic_nseconds}s`;
        }
        return {
          type: 'interval',
          expression: expr,
          timezone: tz,
          ...extras,
        };
      }
      if (this.formData.schedule_type === 'interval' && this.formData.schedule_interval) {
        return {
          type: 'interval',
          expression: this.formData.schedule_interval.trim(),
          timezone: tz,
          ...extras,
        };
      }
      if (this.formData.schedule_type === 'cron' && this.formData.schedule_cron) {
        return {
          type: 'cron',
          expression: this.formData.schedule_cron.trim(),
          timezone: tz,
          ...extras,
        };
      }
      return null;
    },

    resetForm() {
      this.intervalValid = null;
      this.cronValid = null;
      this.formData = defaultForm();
    },

    useScript(name, args, revision) {
      this.openCreateModal('script');
      Object.assign(this.formData, {
        title: name.replace(/\.py$/i,''), session_mode:'manual',
        script_path: name, script_args: args, selectedScript: { name, revision },
      });
    },

    openCreateModal(kind='ai') {
      this._editRequest = null;
      this.resetForm();
      this.formData.kind = kind;
      this.showModal = true;
      this.loadModelsForPicker();
    },

    async loadModelsForPicker() {
      if (this.availableModels.length > 0) return;
      this.loadingModels = true;
      try {
        const data = await BoarAiStore.api.getModels();
        this.availableModels = data.models || [];
      } catch (e) {
        console.warn('Failed to load models for task picker:', e);
        this.availableModels = [];
      } finally {
        this.loadingModels = false;
      }
    },

    async openEditModal(task) {
      // Fetch independent lists alongside details. A newer edit/create wins.
      const request = this._editRequest = Symbol();
      const [details] = await Promise.all([
        BoarAiStore.api.getTask(task.task_id).catch(() => null),
        this.loadSessionsForPicker(),
        this.loadModelsForPicker(),
      ]);
      if (request !== this._editRequest) return;
      const full = details || task;
      const s = full.schedule || {};
      const periodic = {};
      const expr = s.expression || '';
      let scheduleType = s.type || '';
      if (s.type === 'interval' && expr.includes('@')) {
        const [head, tail] = expr.split('@');
        const parts = (tail || '').split(':').map(Number);
        const modes = { '1d': 'daily', '1h': 'hourly', '1w': 'weekly', '1M': 'monthly' };
        if (modes[head]) {
          scheduleType = 'periodic';
          periodic.periodic_mode = modes[head];
          const names = {
            daily: ['periodic_daily_hour', 'periodic_daily_minute'],
            hourly: ['periodic_hourly_minute'],
            weekly: ['periodic_weekly_weekday', 'periodic_weekly_hour', 'periodic_weekly_minute', 'periodic_weekly_second'],
            monthly: ['periodic_monthly_day', 'periodic_monthly_hour', 'periodic_monthly_minute', 'periodic_monthly_second'],
          }[modes[head]];
          names.forEach((name, i) => { periodic[name] = parts[i]; });
        }
      }
      let runAt = '';
      if (s.next_run_at) runAt = String(s.next_run_at).slice(0, 16);

      this.formData = Object.assign(defaultForm(), {
        isEdit: true,
        editTaskId: full.task_id,
        title: full.title || '',
        description: full.description || '',
        kind: full.kind || 'ai',
        script_path: full.script_path || '',
        script_args: (full.script_args || []).join(' '),
        original_args: full.script_args || [],
        session_id: full.session_id || '',
        session_mode: full.session_mode || 'once',
        prompt: full.prompt || '',
        agent_id: full.agent_id || '',
        model_mode: full.model ? 'specify' : 'default',
        model: full.model || '',
        max_retries: full.max_retries || 0,
        timeout_seconds: full.timeout_seconds || 0,
        schedule_type: scheduleType,
        schedule_run_at: runAt,
        schedule_interval: s.type === 'interval' ? (s.expression || '') : '',
        schedule_cron: s.type === 'cron' ? (s.expression || '') : '',
        schedule_timezone: s.timezone || 'UTC',
        original_schedule: full.schedule || null,
        reschedule_on_failure: s.reschedule_on_failure !== false,
        max_consecutive_failures: s.max_consecutive_failures || 0,
        run_immediately: !!s.run_immediately,
        execute_now: false,
        ...periodic,
      });
      if (full.notification) {
        this.formData.originalNotice = JSON.stringify(full.notification);
        this.formData.notification = JSON.parse(this.formData.originalNotice);
      }
      this.intervalValid = this.formData.schedule_interval
        ? this.validateInterval(this.formData.schedule_interval) : null;
      this.cronValid = this.formData.schedule_cron
        ? this.validateCron(this.formData.schedule_cron) : null;
      this.showModal = true;
    },

    closeModal() {
      this.showModal = false;
      this.resetForm();
    },

    setModelMode(mode) {
      this.formData.model_mode = mode;
      if (mode === 'default') this.formData.model = '';
    },

    setSessionMode(mode) {
      this.formData.session_mode = mode;
      if (mode === 'manual') this.loadSessionsForPicker();
    },

    async loadTasks() {
      const request = this._listRequest = Symbol();
      this.loading = true;
      try {
        // Fetch summaries in batches so search, counts and filters include older tasks.
        const byId = new Map();
        const limit = 500;
        for (let offset=0; ; offset+=limit) {
          const batch = await BoarAiStore.api.getTasks({ limit, offset });
          if (request!==this._listRequest || this._isDestroyed) return;
          const before = byId.size;
          for (const task of batch) byId.set(task.task_id, task);
          if (batch.length<limit || byId.size===before) break;
        }
        this.hasLoaded = true;
        this.loadFailed = false;
        const previous = this.tasks.find(t=>t.task_id===this.detailTaskId);
        this.tasks = [...byId.values()];
        const expanded = this.tasks.find(t=>t.task_id===this.detailTaskId);
        if (expanded) {
          if (previous) {
            // Preserve expanded content while fetching the updated tree.
            Object.assign(expanded, { ...previous, ...expanded });
          }
          this.loadDetail(expanded);
        } else if (this.detailTaskId) this.detailTaskId = null;
      } catch (e) {
        if (request===this._listRequest) this.loadFailed = true;
      } finally {
        if (request===this._listRequest) {
          this.loading = false;
          if (this._refreshPending && !this._isDestroyed) {
            this._refreshPending = false;
            this.loadTasks();
          }
        }
      }
    },

    async saveTask() {
      if (!this.canSubmit) {
        if (this.formData.kind === 'ai' && !this.formData.prompt?.trim()) {
          BoarAiStore.actions.error(this.t('tasks.aiTaskPromptRequired'));
        } else if (this.formData.kind === 'script' && !this.formData.script_path?.trim()) {
          BoarAiStore.actions.error(this.t('tasks.scriptTaskPathRequired'));
        } else if (this.formData.schedule_type === 'once' && !this.formData.schedule_run_at) {
          BoarAiStore.actions.error(this.t('tasks.selectRunTime'));
        } else if (this.formData.schedule_type === 'interval' && !this.validateInterval(this.formData.schedule_interval)) {
          BoarAiStore.actions.error(this.t('tasks.intervalFormatError'));
        } else if (this.formData.schedule_type === 'cron' && !this.validateCron(this.formData.schedule_cron)) {
          BoarAiStore.actions.error(this.t('tasks.cronFormatError'));
        }
        return;
      }

      this.formData.saving = true;
      try {
        const payload = {
          title: this.formData.title.trim(),
          description: this.formData.description || '',
          kind: this.formData.kind,
          max_retries: parseInt(this.formData.max_retries) || 0,
          timeout_seconds: parseInt(this.formData.timeout_seconds) || 0,
        };

        if (this.formData.kind === 'ai') {
          payload.agent_id = this.formData.agent_id || null;
          payload.prompt = this.formData.prompt.trim();
          payload.model = this.formData.model_mode === 'specify' ? this.formData.model?.trim() || null : null;
        }
        if (this.formData.kind === 'script') {
          payload.script_path = this.formData.script_path.trim();
          const selected = this.formData.selectedScript;
          if (selected && selected.name === payload.script_path) payload.script_revision = selected.revision;
          const args = this.formData.script_args || '';
          if (args !== (this.formData.original_args || []).join(' ')) {
            payload.script_args = args.trim().split(/\s+/).filter(Boolean);
          }
        }
        if (this.formData.session_mode) {
          payload.session_mode = this.formData.session_mode;
        }
        if (this.formData.session_id?.trim()) {
          payload.session_id = this.formData.session_id.trim();
        }

        const cfg = this.formData.notification;
        if (cfg.enabled && JSON.stringify(cfg)!==this.formData.originalNotice) payload.notification=cfg;
        if (!cfg.enabled && this.formData.originalNotice) payload.notification=null;
        const schedule = this.buildSchedulePayload();
        const previous = this.formData.original_schedule;
        const unchanged = this.sameSchedule(schedule, previous);
        if (schedule && !unchanged) {
          payload.schedule = schedule;
        } else if (this.formData.isEdit && previous && !this.formData.schedule_type) {
          payload.schedule = null;
        }

        if (this.formData.isEdit) {
          const updated = await BoarAiStore.api.updateTask(this.formData.editTaskId, payload);
          const idx = this.tasks.findIndex(t => t.task_id === this.formData.editTaskId);
          if (idx >= 0) this.tasks[idx] = { ...this.tasks[idx], ...updated };
        } else {
          const task = await BoarAiStore.api.createTask(payload);
          this.clearFilters();
          this.tasks = [task, ...this.tasks.filter(t=>t.task_id!==task.task_id)];
        }
        this.closeModal();
      } catch (e) {
        BoarAiStore.actions.error(e.message || window.i18n?.t('notifications.saveTaskFailed') || 'Failed to save task');
      } finally {
        this.formData.saving = false;
      }
    },

    toggleDetail(task) {
      this.detailTaskId = this.detailTaskId===task.task_id?null:task.task_id;
      if (this.detailTaskId) this.loadDetail(task);
    },

    async loadDetail(task) {
      const request = this._detailRequest = Symbol();
      try {
        const tree = await BoarAiStore.api.getTaskTree(task.task_id);
        if (tree && request===this._detailRequest && this.detailTaskId===task.task_id) Object.assign(task,tree);
      } catch (error) {
        if (request===this._detailRequest && this.detailTaskId===task.task_id) BoarAiStore.actions.error(error.message);
      }
    },

    isTaskBusy(t) { return !!(this.busyTaskIds && this.busyTaskIds[t.task_id]); },
    async withTaskBusy(t, fn) {
      this.busyTaskIds = { ...(this.busyTaskIds||{}), [t.task_id]: true };
      try { await fn(); } finally { this.busyTaskIds = { ...(this.busyTaskIds||{}), [t.task_id]: false }; }
    },
    async executeTask(t) { await this.withTaskBusy(t, async () => { try{await BoarAiStore.api.executeTask(t.task_id);await this.loadTasks();}catch(e){BoarAiStore.actions.error(e.message);} }); },
    async cancelTask(t) {
      if (!await BoarAiStore.actions.confirm({
        title: this.t('tasks.cancel'), message: this.t('interface.stopTask', {name: t.title}),
        confirmText: this.t('tasks.cancel'), type: 'danger',
      })) return;
      if (!this.canCancel(t)) return;
      await this.withTaskBusy(t, async () => { try{await BoarAiStore.api.cancelTask(t.task_id);t.status='cancelled';}catch(e){BoarAiStore.actions.error(e.message);} }); },
    async pauseTask(t) { await this.withTaskBusy(t, async () => { try{await BoarAiStore.api.pauseTask(t.task_id);t.status='paused';}catch(e){BoarAiStore.actions.error(e.message);} }); },
    async resumeTask(t) { await this.withTaskBusy(t, async () => { try{await BoarAiStore.api.resumeTask(t.task_id);await this.loadTasks();}catch(e){BoarAiStore.actions.error(e.message);} }); },
    async reenableTask(t) { await this.withTaskBusy(t, async () => { try{await BoarAiStore.api.updateTask(t.task_id,{status:'pending',retry_count:0,result:null,error:null,progress:0});await this.loadTasks();}catch(e){BoarAiStore.actions.error(e.message);} }); },
    async confirmDelete(t) {
      const confirmed = await BoarAiStore.actions.confirm({
        title: window.i18n?.t('notifications.deleteConfirmTitle') || 'Delete?',
        message: t.kind==='script' ? this.t('scripts.deleteTask') : window.i18n?.t('notifications.deleteConfirmMessage') || 'Are you sure you want to delete this task?',
        confirmText: window.i18n?.t('common.delete') || 'Delete',
        type: 'danger',
      });
      if (!confirmed) return;
      await this.withTaskBusy(t, async () => {
        try { await BoarAiStore.api.deleteTask(t.task_id); this.tasks=this.tasks.filter(x=>x.task_id!==t.task_id); } catch(e) { BoarAiStore.actions.error(e.message); }
      });
    },

    async loadSessionsForPicker() {
      // Always reload so the picker sees newly-created sessions
      this.loadingSessions = true;
      try {
        const list = await BoarAiStore.api.getSessions({ limit: 100, sort: 'updated_at', order: 'desc' });
        // getSessions maps to {id,title,time,...} but the template expects session_id & updated_at
        this.sessions = (list || []).map(s => ({ ...s, session_id: s.id, updated_at: s.updated_at || s.time }));
      } catch (e) {
        console.error('Failed to load sessions:', e);
      } finally {
        this.loadingSessions = false;
      }
    },

    formatSessionTime(iso) {
      return window.UiKit ? window.UiKit.formatTime(iso, window.i18n) : '';
    },

    clearFilters() {
      this.scope = 'all';
      this.activeKindFilter = 'all';
      this.searchQuery = '';
      this.pageNumber = 1;
    },
    goToPage(page) {
      this.pageNumber = page;
      this.$nextTick(() => this.$refs.board?.scrollIntoView({ block:'start' }));
    },
    hasNextRun(task) {
      return !!task.schedule?.next_run_at && ['pending','running','queued'].includes(task.status)
        && (task.status==='pending' || task.schedule.type!=='once');
    },
    needsAttention(task) {
      return task.status==='failed' || (task.status==='pending' && !task.active_run_id &&
        (task.last_run || task.run_history?.at(-1))?.status==='failed');
    },
    hasConsole(task) {
      return task.kind==='script' && !!(task.run_count || task.run_history?.length || task.active_run_id);
    },
    statusKey(task) {
      return task.status==='pending' && this.hasNextRun(task) ? 'scheduled' : task.status;
    },
    statusLabel(task) {
      const key = this.statusKey(task);
      if (key==='scheduled') return this.t('taskBoard.scheduled');
      if (key==='pending') return this.t('taskBoard.pending');
      return this.t('tasks.' + key);
    },
    progressPercent(task) { return Math.min(100, Math.max(0, Math.round(task.progress * 100))); },
    canExecute(t) { return !['running','queued','paused'].includes(t.status); },
    canCancel(t) { return ['running','queued'].includes(t.status); },
    canPause(t) { return t.status==='running'; },
    canResume(t) { return t.status==='paused'; },
    formatTime(iso) {
      if (!iso) return '–';
      const date = new Date(iso);
      return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
    },
    // The API stores next_run_at in the schedule's timezone, not the browser's.
    formatScheduleTime(s) {
      return s?.next_run_at ? `${String(s.next_run_at).replace('T',' ').slice(0,19)} (${s.timezone||'local'})` : '–';
    },
    shortTime(iso) {
      const value = String(iso).replace('T',' ').slice(0,19).replace(/(\d\d:\d\d):00$/, '$1');
      return value.startsWith(new Date().getFullYear()+'-') ? value.slice(5) : value;
    },
    isCurrentSlot(task) {
      // A recurring run advances its deadline on completion. While it runs,
      // avoid presenting the expired slot as the next execution time.
      if (!this.canCancel(task)) return false;
      const now = this.wallTime(task.schedule.timezone);
      return !!now && task.schedule.next_run_at.slice(0,19)<=now;
    },
    scheduleLabel(s) {
      let label = s.type==='once' ? this.t('tasks.scheduleOnce') : this.t('tasks.scheduleCron');
      if (s.type==='interval' && s.expression) {
        const period = {'1d':'Daily', '1h':'Hourly', '1w':'Weekly', '1M':'Monthly'}[s.expression.split('@')[0]];
        const amount = /^(\d+)\s*([smhd])/i.exec(s.expression);
        if (s.expression.includes('@') && period) label = this.t('tasks.periodic'+period);
        else if (amount) {
          const unit = {s:'seconds',m:'minutes',h:'hours',d:'days'}[amount[2].toLowerCase()];
          label = this.t('taskBoard.every', { value:amount[1], unit:this.t('tasks.'+unit), short:amount[2].toLowerCase() });
        } else label = s.expression;
      }
      return [label, s.timezone].filter(Boolean).join(' · ');
    },

  }
};

// Exposed for app.js lazyPage(): a classic script's top-level `const` is
// module-scoped to the script and never becomes a window property.
window.TasksPage = TasksPage;
