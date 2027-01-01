const AGENT_ICON_OPTIONS = [
  'bot', 'code', 'pen-tool', 'clipboard-list', 'globe', 'brain',
  'sparkles', 'zap', 'star', 'heart', 'shield', 'crown',
  'users', 'user-cog', 'wand-2', 'magic', 'palette', 'music',
  'book-open', 'graduation-cap', 'microscope', 'atom', 'test-tube',
  'settings-2', 'sliders', 'filter', 'search', 'eye', 'bell'
];

// An agent name becomes a folder name on disk (.boarai/agents/<name>/), so the
// accepted set stays conservative: '.' / '/' / '\' would escape the directory.
const AGENT_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,48}$/;

/**
 * Data Page Component
 * 
 * Data management view with secondary navigation.
 * Uses TailwindCSS for styling.
 * Supports internationalization (i18n).
 * Uses Lucide Icons for all icons.
 */

const DataPage = {
  name: 'DataPage',
  
  template: `
    <div class="data-page page-shell animate-fade-in flex flex-col flex-1 min-h-0">
      <!-- Secondary Navigation -->
      <div class="mb-6">
        <tab-bar :model-value="activeTab" :tabs="tabs"
                 @update:model-value="switchDataTab"></tab-bar>
      </div>

      <!-- Tab Content -->
      <div class="space-y-4">
        
        <!-- Owner Settings Tab -->
        <div v-if="activeTab === 'ownerSettings'" class="space-y-4">
          <card-section icon="user-cog" :title="t('data.ownerSettings')" body-class="p-4">
            <template #header-actions>
              <span v-if="userContent !== savedOwner" class="text-xs text-primary">{{ t('common.unsaved') }}</span>
              <span v-else-if="ownerSaved" class="text-xs text-mint-500 flex items-center gap-1">
                <i data-lucide="check" class="w-3 h-3"></i>
                {{ t('common.saved') || 'Saved' }}
              </span>
            </template>
            <button v-if="!userContent && !ownerLoadError && !ownerLoading" class="profile-template" @click="userContent=t('data.userContentHint')">{{ t('interface.template') }}</button>
            <textarea v-model="userContent" :aria-label="t('data.ownerSettings')"  :disabled="ownerLoading || ownerSaving || ownerLoadError" rows="12"
                        class="w-full px-3 py-2 text-sm font-mono bg-gray-50 dark:bg-gray-700/50 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-700 dark:text-gray-300 focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all resize-y"
                        :placeholder="t('data.userContentHint') || 'Your profile content (saved to .boarai/user/user.md)'"></textarea>
              <p class="text-xs text-gray-500 mt-2">{{ t('data.userContentDesc') || 'This content is saved to .boarai/user/user.md and can be read by AI agents.' }}</p>
              <div class="flex items-center gap-3 pt-3">
                <button @click="saveOwnerSettings"
                        class="px-4 py-2 text-sm font-medium bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors flex items-center gap-2"
                        :disabled="ownerSaving || ownerLoading || ownerLoadError">
                  <i v-if="ownerSaving" data-lucide="loader" class="w-4 h-4 animate-spin"></i>
                  <i v-else data-lucide="save" class="w-4 h-4"></i>
                  {{ t('common.save') || 'Save' }}
                </button>
                <button @click="loadOwnerSettings" :disabled="ownerLoading || ownerSaving"
                        class="px-4 py-2 text-sm font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-lg hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors flex items-center gap-2">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
                  {{ t('common.refresh') || 'Refresh' }}
                </button>
                <i v-if="ownerLoading" data-lucide="loader" class="w-4 h-4 animate-spin" role="status" :aria-label="t('common.loading')"></i>
                <span v-else-if="ownerLoadError" role="alert">{{ t('extensions.loadFailed') }}</span>
              </div>
          </card-section>
        </div>

        <!-- Role Management Tab (Agent Management) -->
        <div v-if="activeTab === 'roleManagement'"  :class="{ 'agent-editing': mobileEditor && selectedAgent }" class="agent-layout flex flex-col lg:flex-row flex-1 min-h-0 ${UiClasses.card} overflow-hidden" :style="{ minHeight: 'calc(100vh - 200px)' }">
          <!-- Left: Agent List -->
          <div class="agent-list lg:w-72 shrink-0">
            <button v-if="agentDirty" class="agent-resume" @click="mobileEditor=true">{{ t('common.unsaved') }} · {{ t('common.edit') }}</button>
            <div class="flex flex-col h-full border-r border-gray-200 dark:border-gray-700">
              <div class="px-3 py-2.5 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between shrink-0">
                <h3 class="text-sm font-semibold text-gray-900 dark:text-white">{{ t('agents.title') }}</h3>
                <button @click="createNewAgent"
                        class="flex items-center gap-1 px-2 py-1 text-xs font-medium bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors">
                  <i data-lucide="plus" class="w-3 h-3"></i>
                  {{ t('agents.createAgent') }}
                </button>
              </div>
              <div class="p-2 flex-1 min-h-0 flex flex-col">
                <div class="relative mb-2 shrink-0">
                  <i data-lucide="search" class="absolute left-2.5 top-1/2 -translate-y-1/2 w-3 h-3 text-gray-500"></i>
                  <input v-model="agentSearchQuery" type="text" :placeholder="t('agents.searchPlaceholder')"
                         class="w-full pl-8 pr-3 py-1.5 text-xs bg-gray-50 dark:bg-gray-700/50 border border-gray-200 dark:border-gray-600 rounded-lg focus:ring-1 focus:ring-primary/50 focus:border-primary">
                </div>
                <div v-if="agentLoading" class="text-center py-4 text-xs text-gray-500 shrink-0">{{ t('common.loading') }}</div>
                <div v-else class="space-y-0.5 flex-1 overflow-y-auto min-h-0">
                  <button type="button" v-for="agent in filteredAgents" :key="agent.name"
                       @click="onSelectAgent(agent)"
                       class="w-full text-left flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer transition-all text-xs"
                       :class="selectedAgent?.name === agent.name
                         ? 'bg-primary/10 text-primary ring-1 ring-primary/20'
                         : 'text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/50'">
                    <i :data-lucide="agent.avatar || 'bot'" class="w-4 h-4 shrink-0"></i>
                    <span class="min-w-0"><span class="block truncate font-medium">{{ agent.name }}</span>
                      <span class="block truncate text-xs text-gray-500">{{ agent.description || t('agents.' + (agent.is_default ? 'default' : agent.delegatable ? 'available' : 'direct')) }}</span>
                    </span>
                    <span v-if="agent.is_default" class="ml-auto text-[11px] text-primary">⭐</span>
                  </button>
                  <div v-if="filteredAgents.length === 0" class="text-center py-4 text-xs text-gray-500">
                    {{ agentSearchQuery.trim() ? (t('agents.noMatch') || 'No matching agents') : t('interface.firstAgent') }}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Right: Agent Editor -->
          <div class="agent-editor flex-1 min-w-0 flex flex-col">
            <div v-if="!selectedAgent" class="flex-1 flex items-center justify-center p-8 text-center">
              <div>
                <i data-lucide="bot" class="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-3"></i>
                <p class="text-sm ${UiClasses.statLabel}">{{ t(agentList.length ? 'agents.selectHint' : 'interface.firstAgent') }}</p>
              </div>
            </div>
            <div v-else class="flex flex-col h-full overflow-hidden">
              <!-- Editor Header -->
              <button class="agent-back" @click="mobileEditor = false">← {{ t('agents.title') }}</button>
              <div class="px-4 py-3 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between shrink-0">
                <h3 class="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                  <i :key="agentForm.avatar" :data-lucide="agentForm.avatar || 'bot'" class="w-4 h-4 text-primary"></i>
                  {{ isNewAgent ? (t('agents.createNewAgent') || 'New Agent') : (t('agents.editAgent') || 'Edit') + ': ' + selectedAgent.name }}
                  <span v-if="selectedAgent?.is_default" class="text-[11px] px-1.5 py-0.5 bg-primary/10 text-primary rounded-full">{{ t('common.default') || 'Default' }}</span>
                  <span v-if="agentDirty" class="text-[11px] font-normal text-sun-500">{{ t('common.unsaved') || 'Unsaved' }}</span>
                </h3>
                <div class="flex items-center gap-2">
                  <!-- Any agent may be deleted (the backend reassigns the
                       default flag); only the last remaining one is protected. -->
                  <button v-if="!isNewAgent" @click="deleteAgent(selectedAgent)"
                          :disabled="agentSaving || agentList.length <= 1"
                          :title="deleteAgentTooltip"
                          :aria-label="deleteAgentTooltip"
                          class="px-2.5 py-1.5 text-xs font-medium bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 rounded-lg hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                    <i data-lucide="trash-2" class="w-3 h-3 inline"></i>
                  </button>
                  <button v-if="!isNewAgent && selectedAgent && !selectedAgent.is_default" @click="setAsDefault(selectedAgent)"
                          :disabled="agentSaving"
                          :title="t('agents.setDefault')"
                          :aria-label="t('agents.setDefault')"
                          class="px-2.5 py-1.5 text-xs font-medium bg-sun-50 dark:bg-sun-900/20 text-sun-700 dark:text-sun-300 rounded-lg hover:bg-sun-100 dark:hover:bg-sun-900/40 transition-colors flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed">
                    <i data-lucide="star" class="w-3 h-3"></i>
                  </button>
                  <button @click="saveAgent"
                          class="px-3 py-1.5 text-xs font-medium bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors flex items-center gap-1"
                          :disabled="agentSaving">
                    <i v-if="agentSaving" data-lucide="loader" class="w-3 h-3 animate-spin"></i>
                    <i v-else data-lucide="save" class="w-3 h-3"></i>
                    {{ t('common.save') || 'Save' }}
                  </button>
                </div>
              </div>
              <div class="flex gap-4 px-4 border-b border-gray-200 dark:border-gray-700 overflow-x-auto shrink-0">
                <button v-for="tab in ['profile','access','growth']" :key="tab" @click="roleTab=tab"
                  class="py-2 text-sm whitespace-nowrap border-b-2" :class="roleTab===tab ? 'border-primary text-primary font-semibold' : 'border-transparent text-gray-500'">{{ t('agents.'+tab) }}</button>
              </div>
              <div class="p-4 space-y-4 flex-1 overflow-y-auto min-h-0">
                <template v-if="roleTab==='profile'">
                <div v-if="isNewAgent" class="flex flex-wrap gap-2">
                  <button v-for="key in ['developer','reviewer','researcher','writer','analyst']" :key="key" class="rounded-lg px-3 py-2 text-xs bg-primary/10 text-primary" @click="applyRoleTemplate(key)">{{ t('agents.'+key) }}</button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label class="${UiClasses.label} mb-1">{{ t('agents.name') }} <span class="text-error">*</span></label>
                    <input v-model="agentForm.name" :disabled="!isNewAgent" type="text" maxlength="48"
                           :placeholder="t('agents.namePlaceholder')" :aria-invalid="!!agentNameError"
                           class="w-full ${UiClasses.inputSm} disabled:opacity-50"
                           :class="agentNameError ? 'border-red-400 focus:border-red-400 focus:ring-red-400/40' : ''">
                    <p v-if="agentNameError" class="mt-1 text-[11px] text-red-500">{{ agentNameError }}</p>
                  </div>
                  <div>
                    <label class="${UiClasses.label} mb-1">{{ t('agents.avatar') }}</label>
                    <select v-model="agentForm.avatar"
                            class="w-full ${UiClasses.inputSm}">
                      <option v-for="icon in agentIconOptions" :key="icon" :value="icon">{{ t('interface.avatar_' + icon) }}</option>
                    </select>
                  </div>
                </div>
                <label class="block text-sm">{{ t('agents.duties') }}
                  <input v-model.trim="agentForm.description" maxlength="160" class="mt-1 w-full ${UiClasses.inputSm}">
                </label>
                <label v-for="field in ['zone1Identity','zone1Rules']" :key="field" class="block text-sm">{{ t('agents.'+field) }}
                  <textarea v-model="agentForm[field==='zone1Identity' ? 'zone1_identity' : 'zone1_rules']" rows="4" class="mt-1 w-full ${UiClasses.inputSm}"></textarea>
                </label>
                <label class="block text-sm">{{ t('agents.model') }}
                  <input v-model.trim="agentForm.model" class="mt-1 w-full ${UiClasses.inputSm}">
                </label>
                </template>
                <template v-else-if="roleTab==='growth'">
                  <label class="block text-sm">{{ t('agents.knowledge') }}
                    <textarea v-model="agentForm.knowledge" maxlength="4000" rows="6" class="mt-1 w-full ${UiClasses.inputSm}"></textarea>
                  </label>
                  <router-link to="/settings?tab=learning" class="block text-sm text-primary">{{ t('agents.review') }} →</router-link>
                  <h4 class="text-sm font-semibold">{{ t('agents.history') }}</h4>
                  <div v-for="event in teamActivity.filter(e=>e.agent===agentForm.name)" :key="event.started" class="text-xs flex gap-4">
                    <span>{{ new Date(event.started*1000).toLocaleString() }}</span><strong>{{ t('agents.'+event.status) }}</strong>
                    <span v-if="event.tokens">{{ event.tokens }} tokens</span>
                    <span v-if="event.seconds!=null">{{ event.seconds }}s · {{ t('agents.calls',{count:event.calls}) }}</span>
                  </div>
                </template>
                <div v-else class="space-y-3">
                  <p v-if="selectedAgent.is_default" class="text-sm text-primary">{{ t('agents.leadHint') }}</p>
                  <label v-else class="flex gap-2 text-sm"><input type="checkbox" v-model="agentForm.delegatable">{{ t('agents.delegate') }}</label>
                  <fieldset><legend class="text-sm mb-2">{{ t('agents.skills') }}</legend>
                    <div class="flex gap-2 flex-wrap">
                      <label v-for="skill in [...new Set([...teamSkills,...agentForm.skills])]" :key="skill" class="text-xs px-2 py-1 rounded-lg border">
                        <input type="checkbox" :value="skill" v-model="agentForm.skills" :disabled="agentForm.skills.length>=6 && !agentForm.skills.includes(skill)"> {{ skill }}
                      </label>
                      <small v-if="!teamSkills.length">{{ t('agents.noSkills') }}</small>
                    </div>
                  </fieldset>
                  <label class="block text-sm">{{ t('agents.limit') }}
                    <input type="number" min="0" step="1" v-model.number="agentForm.max_tool_calls" class="w-full ${UiClasses.inputSm}">
                  </label>
                  <fieldset class="min-w-0 space-y-2">
                    <legend class="${UiClasses.label}">{{ t('agents.allowedTools') }}</legend>
                    <label class="flex items-center gap-3 p-3 rounded-lg border cursor-pointer"
                           :class="isAllTools ? 'bg-primary/5 border-primary/30' : 'border-gray-200 dark:border-gray-600'">
                      <input type="checkbox" class="accent-primary" :checked="isAllTools" @change="toggleAllTools($event.target.checked)">
                      <span class="flex-1">
                        <span class="block text-sm font-medium">{{ t('agents.allTools') }}</span>
                        <span class="block text-xs text-gray-500 dark:text-gray-400">{{ t('agents.allToolsHint') }}</span>
                      </span>
                    </label>
                    <template v-if="showToolPicker">
                      <div class="flex items-center gap-2">
                        <input v-model="toolSearch" type="search" :aria-label="t('agents.searchTools')"
                               :placeholder="t('agents.searchTools')" class="${UiClasses.inputSm} min-w-0 flex-1">
                        <span class="text-xs shrink-0" aria-live="polite">{{ t('agents.selectedCount', {count: selectedTools.size}) }}</span>
                      </div>
                      <p v-if="!selectedTools.size" class="text-xs text-sun-500">{{ t('agents.noToolSelected') }}</p>
                      <div class="rounded-lg border border-gray-200 dark:border-gray-600 p-2 max-h-48 overflow-y-auto space-y-2">
                        <div v-if="toolLoading" class="text-xs text-gray-500">{{ t('common.loading') }}</div>
                        <div v-else-if="!groupedTools.length" class="py-3 text-center text-xs text-gray-500">{{ t('agents.noToolMatch') }}</div>
                        <template v-else>
                          <div v-for="group in groupedTools" :key="group.key">
                            <label class="flex items-center gap-2 px-2 py-1 text-xs font-medium cursor-pointer">
                              <input type="checkbox" class="accent-primary" :checked="group.count === group.tools.length"
                                     :indeterminate="group.count > 0 && group.count < group.tools.length"
                                     @change="toggleToolGroup(group.tools, $event.target.checked)">
                              {{ group.label }}
                              <span class="text-gray-500 dark:text-gray-400">{{ group.count }} / {{ group.tools.length }}</span>
                            </label>
                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1">
                              <label v-for="tool in group.tools" :key="tool.name" :title="tool.description"
                                     class="flex items-center gap-2 px-2 py-1 rounded-md cursor-pointer text-xs font-mono"
                                     :class="selectedTools.has(tool.name) ? 'bg-primary/10 text-primary' : 'hover:bg-gray-50 dark:hover:bg-gray-700'">
                                <input type="checkbox" class="accent-primary" :checked="selectedTools.has(tool.name)" @change="toggleTool(tool.name)">
                                <span style="overflow-wrap:anywhere">{{ tool.name }}</span>
                              </label>
                            </div>
                          </div>
                        </template>
                      </div>
                    </template>
                  </fieldset>
                  <div>
                    <label class="${UiClasses.label} mb-1">{{ t('agents.allowedPaths') || 'Allowed File Paths' }}</label>
                    <textarea v-model="agentForm.allowed_paths_text" rows="1"
                              :placeholder="t('agents.allowedPathsHint')"
                              class="w-full px-2.5 py-1.5 text-xs font-mono bg-gray-50 dark:bg-gray-700/50 border border-gray-200 dark:border-gray-600 rounded-lg focus:ring-1 focus:ring-primary/50 focus:border-primary resize-none"></textarea>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Memory Management Tab -->
        <div v-if="activeTab === 'memoryManagement'" class="memory-panel">
          <header class="mem-head">
            <h2>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5"/></svg>
              {{ t('memory.entries') }}
            </h2>
            <router-link to="/settings?tab=learning">{{ t('interface.learnSettings') }} →</router-link>
            <button @click="loadMemoryData" :disabled="memLoading" :aria-label="t('common.refresh')" :title="t('common.refresh')">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1 7M20 4v6h-6"/></svg>
            </button>
            <button @click="doConsolidate" :disabled="memLoading || (!memTotal && !memSearch && !memTypeFilter)" :title="!memTotal && !memSearch && !memTypeFilter ? t('memory.entries') + ' · 0' : ''" class="mem-merge">
              {{ t('memory.consolidate') }} · {{ memPod ? t('memory.selected') : t('memory.global') }}
            </button>
          </header>

          <!-- Staging List -->
          <card-section v-if="stagingList.length > 0" :title="t('memory.staging')" body-class="p-0">
            <div class="divide-y divide-gray-100 dark:divide-gray-700">
              <div v-for="item in stagingList" :key="item.id" class="px-4 py-3 flex items-center justify-between">
                <div class="flex-1 min-w-0 mr-4">
                  <p class="text-sm text-gray-900 dark:text-white truncate">{{ item.epitaph ? item.epitaph.substring(0, 120) : item.id }}</p>
                  <p class="text-xs text-gray-500 mt-1">
                    {{ item.source_pod || '' }} · {{ item.status || 'pending' }}
                    <span v-if="item.confidence" class="ml-2">置信度: {{ (item.confidence * 100).toFixed(0) }}%</span>
                  </p>
                </div>
                <div class="flex items-center gap-2">
                  <button @click="confirmStagingItem(item)" class="px-3 py-1.5 text-xs font-medium bg-mint-700 text-white rounded hover:bg-mint-800">{{ t('memory.stagingConfirm') }}</button>
                  <button @click="rejectStagingItem(item)" class="px-3 py-1.5 text-xs font-medium bg-red-500 text-white rounded hover:bg-red-600">{{ t('memory.stagingReject') }}</button>
                </div>
              </div>
            </div>
          </card-section>

          <section class="mem-sheet" :aria-label="t('memory.entries')" :aria-busy="memLoading">
            <button class="mem-filter-toggle" :aria-expanded="showMemoryFilters" @click="showMemoryFilters = !showMemoryFilters">
              {{ t('interface.filters') }} · {{ memTypeFilter ? memTypeLabel(memTypeFilter) : t('memory.allTypes') }}
            </button>
            <div class="mem-controls" :class="{ 'filters-open': showMemoryFilters }">
              <label class="mem-find">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
                <input type="search" v-model="memSearch" @input="queueMemorySearch"
                       @keydown.enter="!$event.isComposing && searchMemory()"
                       :placeholder="t('memory.searchHint')" :aria-label="t('memory.search')">
              </label>
              <select v-model="memPod" @change="searchMemory()" :title="memPod || t('memory.allPods')" :aria-label="t('memory.scope')">
                <option value="">{{ t('memory.allPods') }}</option>
                <option v-for="pod in memPods" :key="pod" :value="pod">{{ memoryScopeLabel(pod) }}</option>
              </select>
              <select v-model="memSort" @change="searchMemory()" :aria-label="t('memory.sort')">
                <option value="updated_at">{{ t('memory.recent') }}</option>
                <option value="importance">{{ t('memory.importantFirst') }}</option>
              </select>
            </div>
            <div class="mem-types" :aria-label="t('memory.entryType')" role="group">
              <button v-for="type in memTypes" :key="type" :data-kind="type" :aria-pressed="memTypeFilter === type"
                      @click="memTypeFilter = type; searchMemory()">
                <i v-if="type"></i>{{ type ? memTypeLabel(type) : t('memory.allTypes') }}
                <span>{{ type ? memStats.by_type[type] || 0 : memCount }}</span>
              </button>
            </div>
            <div class="mem-rows" ref="memRows">
              <div v-if="!memEntries.length" role="status" class="mem-empty">
                <p>{{ memLoading ? t('memory.loading') : memError || t('memory.noEntries') }}</p>
                <button v-if="!memLoading && (memSearch || memTypeFilter || memPod)" @click="resetMemoryFilters">{{ t('memory.reset') }}</button>
              </div>
              <article v-for="entry in memEntries" :key="entry.pod_uri + entry.entry_id">
                <span class="mem-kind" :data-kind="entry.entry_type">{{ memTypeLabel(entry.entry_type) }}</span>
                <div class="mem-body">
                  <h3 v-if="entry.topic && !entry.content.startsWith(entry.topic)">{{ entry.topic }}</h3>
                  <p>{{ memExpanded.has(entry) ? entry.content : entry.content.slice(0, 200) }}<button v-if="entry.content.length > 200" class="mem-more"
                    :aria-expanded="memExpanded.has(entry)" @click="memExpanded.has(entry) ? memExpanded.delete(entry) : memExpanded.add(entry)">
                    {{ memExpanded.has(entry) ? t('memory.collapse') : '… ' + t('memory.expand') }}</button></p>
                  <div class="mem-meta">
                    <button @click="copyPodUri(entry)" :title="entry.pod_uri + ' · ' + memPodPath(entry.pod_uri)">
                      {{ memoryScopeLabel(entry.pod_uri, true) }}
                    </button>
                    <time>{{ formatDateTime(entry.updated_at || entry.created_at) }}</time>
                    <span v-if="entry.metadata?.channel">{{ memChannelLabel(entry.metadata.channel) }}</span>
                    <span v-for="tag in memVisibleTags(entry)" :key="tag" class="mem-tag">#{{ memTagLabel(tag) }}</span>
                  </div>
                </div>
                <div class="mem-ops">
                  <span :title="t('memory.importance')"><b>★</b> {{ entry.importance.toFixed(2) }}</span>
                  <button :title="t('memory.edit')" :aria-label="t('memory.edit')" @click="editMemoryEntry(entry)">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z"/></svg>
                  </button>
                  <button :title="t('memory.delete')" :aria-label="t('memory.delete')" @click="deleteMemoryEntry(entry)">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>
                  </button>
                </div>
              </article>
            </div>
            <footer v-if="memTotal">
              <span aria-live="polite">{{ memOffset + 1 }}–{{ memOffset + memEntries.length }} / {{ memTotal }}</span>
              <button :disabled="!memOffset || memLoading" @click="searchMemory(memOffset - memLimit)">{{ t('memory.prev') }}</button>
              <button :disabled="memLoading || memOffset + memEntries.length >= memTotal" @click="searchMemory(memOffset + memLimit)">{{ t('memory.next') }}</button>
            </footer>
          </section>
        </div>

        <!-- Recycle Bin Tab -->
        <div v-if="activeTab === 'recycleBin'" class="space-y-4">
          <div class="trash-counts">
            <button v-for="kind in ['session','agent','file']" :key="kind" class="${UiClasses.card}"
                    :aria-pressed="trashFilter === kind" @click="trashFilter = trashFilter === kind ? '' : kind; loadTrash()">
              <strong>{{ trashStats?.by_type?.[kind] || 0 }}</strong>
              {{ t('recycleBin.type' + kind[0].toUpperCase() + kind.slice(1)) }}
            </button>
          </div>
          <!-- Actions -->
          <div class="flex items-center gap-2">
            <select v-model="trashFilter" @change="loadTrash"
                    class="px-3 py-2 text-sm bg-gray-50 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-gray-900 dark:text-white">
              <option value="">{{ t('common.all') || 'All' }}</option>
              <option value="session">{{ t('recycleBin.typeSession') }}</option>
              <option value="agent">{{ t('recycleBin.typeAgent') }}</option>
              <option value="file">{{ t('recycleBin.typeFile') }}</option>
            </select>
            <button @click="loadTrash" class="utility-action">
              <i data-lucide="refresh-cw" class="w-4 h-4"></i>
              {{ t('common.refresh') || 'Refresh' }}
            </button>
            <button v-if="trashList.length > 0" @click="emptyAllTrash"
                    class="px-4 py-2 text-sm font-medium bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors">
              {{ t('recycleBin.purgeAll') }}
            </button>
          </div>

          <!-- Trash List -->
          <div class="${UiClasses.card} overflow-hidden">
            <div v-if="trashList.length === 0 && !trashLoading" class="px-4 py-8 text-center text-gray-500 text-sm">
              <i data-lucide="inbox" class="w-12 h-12 mx-auto mb-3 opacity-30"></i>
              <p>{{ t(trashFilter ? 'interface.noTrashMatches' : 'recycleBin.empty') }}</p>
              <button v-if="trashFilter" class="profile-template" @click="trashFilter=''; loadTrash()">{{ t('common.all') }}</button>
              <p v-else class="text-xs mt-2">{{ t('interface.restoreHint') }}</p>
            </div>
            <div class="divide-y divide-gray-100 dark:divide-gray-700 max-h-[500px] overflow-y-auto">
              <div v-for="item in trashList" :key="item.trash_id" class="px-4 py-3 hover:bg-gray-50 dark:hover:bg-gray-750">
                <div class="flex items-center justify-between">
                  <div class="flex-1 min-w-0 mr-3">
                    <div class="flex items-center gap-2">
                      <span class="text-xs px-2 py-0.5 rounded-full font-medium"
                            :class="typeBadgeClass(item.type)">
                        {{ typeLabel(item.type) }}
                      </span>
                      <span v-if="item.distill_mode === 'pending'" class="text-xs px-2 py-0.5 rounded-full bg-sun-100 text-sun-700 dark:bg-sun-900/30 dark:text-sun-300">
                        {{ t('recycleBin.distillPending') }}
                      </span>
                      <span v-if="item.distill_mode === 'empty' || item.distill_mode === 'failed'" class="text-xs">
                        {{ t('memory.' + item.distill_mode) }}
                      </span>
                      <span v-if="item.distill_mode === 'distilled'" class="text-xs px-2 py-0.5 rounded-full bg-mint-100 text-mint-700 dark:bg-mint-900/30 dark:text-mint-300">
                        {{ t('recycleBin.distilled') }}
                      </span>
                    </div>
                    <p class="text-sm font-medium text-gray-900 dark:text-white mt-1 truncate">{{ trashItemTitle(item) }}</p>
                    <p class="mt-0.5 flex items-center gap-1.5 text-[11px] leading-4 text-gray-400 dark:text-gray-400 min-w-0">
                      <span v-if="item.type === 'session' && trashItemId(item)" class="font-mono truncate">{{ trashItemId(item) }}</span>
                      <span v-if="item.deleted_at" class="shrink-0">{{ formatTrashTime(item.deleted_at) }}</span>
                    </p>
                  </div>
                  <div class="flex items-center gap-1.5">
                    <button @click="restoreTrashItem(item)" class="px-2.5 py-1.5 text-xs font-medium bg-mint-700 text-white rounded hover:bg-mint-800">
                      {{ t('recycleBin.restore') }}
                    </button>
                    <button v-if="item.distill_mode !== 'distilled' && (item.type === 'session' || item.type === 'agent')"
                            @click="distillTrashItem(item)" class="px-2.5 py-1.5 text-xs font-medium bg-primary text-white rounded hover:bg-primary-dark">
                      {{ t('recycleBin.distill') }}
                    </button>
                    <button @click="purgeTrashItem(item)" class="px-2.5 py-1.5 text-xs font-medium bg-red-500 text-white rounded hover:bg-red-600">
                      {{ t('recycleBin.purge') }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Usage Stats Tab (Real API Data) -->
        <div v-if="activeTab === 'usageStats'" class="space-y-4">
          <!-- Actions row: unified range selector (left) + clear (right) -->
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="usage-ranges flex gap-px bg-gray-100 dark:bg-gray-700/50 rounded-md p-px shrink-0">
              <button v-for="r in statRanges" :key="r.id"
                      @click="statRange = r.id" :aria-pressed="statRange === r.id"
                      class="px-2.5 py-1 rounded text-xs font-medium leading-tight transition-all whitespace-nowrap"
                      :class="statRange === r.id
                        ? 'bg-white dark:bg-gray-600 shadow-sm text-gray-900 dark:text-white'
                        : 'text-gray-500 hover:text-gray-600 dark:hover:text-gray-300'">
                {{ r.label }}
              </button>
            </div>
            <button @click="clearUsageStats" :disabled="statsLoading || statsError || !hasUsage" :title="t('interface.clearScope')"
                    class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 hover:bg-red-100 dark:hover:bg-red-500/20 transition-colors">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
              {{ t('data.clearStats') }}
            </button>
          </div>

          <div v-if="statsLoading" role="status" class="py-8 text-center text-sm text-gray-500">{{ t('common.loading') }}</div>
          <div v-else-if="statsError" role="alert" class="py-8 text-center text-sm">
            {{ t('extensions.loadFailed') }}
            <button class="ml-2 text-primary" @click="fetchStats">{{ t('common.retry') }}</button>
          </div>
          <template v-else>
          <div class="data-stat-grid grid grid-cols-2 lg:grid-cols-4 gap-4">
            <!-- Total consumption (follows selected range) -->
            <stat-card :label="t('data.totalTokenUsage')"
                       :value="exactTokens((stats.range?.input || 0) + (stats.range?.completion || 0))"
                       icon="coins" icon-bg="bg-sun-500/10" icon-class="text-sun-500">
              <div class="flex items-center gap-1.5 text-[11px] ${UiClasses.statLabel}">
                <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700/60">{{ statRangeLabel }}</span>
                <span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700/60">{{ stats.range?.requests || 0 }} {{ t('data.requestsUnit') }}</span>
              </div>
            </stat-card>
            <!-- Input tokens (range) -->
            <stat-card :label="t('data.inputTokens')"
                       :value="exactTokens(stats.range?.input ?? stats.tokens?.total ?? 0)"
                       icon="arrow-down-to-line" icon-bg="bg-primary/10" icon-class="text-primary">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] ${UiClasses.statLabel} whitespace-nowrap">{{ t('data.readFromCache') }} {{ formatNumber(stats.range?.cache_read ?? stats.cache?.total_read ?? 0) }}</span>
                <sparkline :data="tokenChartData.map(p => p.value)" :color="chartColor" class="w-20 shrink-0"></sparkline>
              </div>
            </stat-card>
            <!-- Output tokens (range) -->
            <stat-card :label="t('data.completionTokens')"
                       :value="exactTokens(stats.range?.completion ?? stats.tokens?.completion_total ?? 0)"
                       icon="arrow-up-from-line" icon-bg="bg-primary-500/10" icon-class="text-primary-500">
              <div class="flex items-center gap-1.5 text-[11px] ${UiClasses.statLabel}">
                <span>{{ statRangeLabel }} · {{ t('data.completionHint') }}</span>
              </div>
            </stat-card>
            <!-- Cache hit rate (range) -->
            <stat-card :label="t('data.cacheHitRate')"
                       icon="zap" icon-bg="bg-primary-500/10" icon-class="text-primary-500">
              <template #value><span v-if="!(stats.range?.reported_input ?? stats.range?.input)" :title="t('data.noData')">—</span><template v-else>{{ stats.range.hit_rate.toFixed(1) }}<span class="text-sm font-medium text-gray-400">%</span></template></template>
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] ${UiClasses.statLabel} whitespace-nowrap">{{ t('data.cacheWrite') }} {{ formatNumber(stats.range?.cache_created ?? stats.cache?.total_created ?? 0) }}</span>
                <sparkline :data="cacheRateChartData.map(p => p.value)" :color="chartColor" class="w-20 shrink-0"></sparkline>
              </div>
            </stat-card>
          </div>
          
          <div v-if="!hasUsage" class="glass-card ui-empty" role="status">
            <i data-lucide="activity" class="w-8 h-8"></i>
            <p>{{ t('interface.noUsage') }}</p>
          </div>
          <template v-else>
          <!-- Charts -->
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <!-- Token Usage Chart (range switchable: 7d / 30d / monthly) -->
            <div class="${UiClasses.card} p-4">
              <h3 class="text-sm font-semibold text-gray-900 dark:text-white mb-4">{{ t('data.tokenUsageTrend') }}</h3>
              <div v-if="!stats.range?.requests" class="h-[200px] flex items-center justify-center text-xs text-gray-400">{{ t('data.noData') }}</div>
              <line-chart v-else :data="tokenChartData" :height="200" :color="chartColor" :show-area="true"></line-chart>
            </div>
            
            <!-- Cache Hit Rate Over Time -->
            <div class="${UiClasses.card} p-4">
              <h3 class="text-sm font-semibold text-gray-900 dark:text-white mb-4">{{ t('data.cacheHitRateTrend') }}</h3>
              <div v-if="!(stats.range?.reported_input ?? stats.range?.input)" class="h-[200px] flex items-center justify-center text-xs text-gray-400">{{ t('data.noData') }}</div>
              <line-chart v-else :data="cacheRateChartData" :height="200" :color="chartColor" :show-area="true" unit="%"></line-chart>
            </div>
          </div>

          <!-- Breakdowns: per-model & per-provider -->
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div class="${UiClasses.card} p-4">
              <h3 class="text-sm font-semibold text-gray-900 dark:text-white mb-4">{{ t('data.byModel') }}</h3>
              <div v-if="(stats.per_model || []).length === 0"
                   class="text-xs text-gray-400 dark:text-gray-400 py-8 text-center">{{ t('data.noData') }}</div>
              <div v-else class="space-y-3">
                <div v-for="m in stats.per_model.slice(0, 6)" :key="m.model">
                  <div class="flex items-center justify-between gap-2 mb-1">
                    <span class="text-xs font-medium text-gray-700 dark:text-gray-300 truncate" :title="m.model">{{ m.model }}</span>
                    <span class="text-xs text-gray-500 shrink-0 whitespace-nowrap">{{ formatNumber(m.input) }} · {{ m.requests }} {{ t('data.requestsUnit') }} · {{ m.hit_rate }}%</span>
                  </div>
                  <div class="h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
                    <div class="h-full rounded-full transition-all duration-300"
                         :style="{ width: modelBarWidth(m) + '%', background: chartColor }"></div>
                  </div>
                  <div class="mt-0.5 text-[10px] text-gray-400 dark:text-gray-400 truncate">{{ providerLabel(m.provider) }}</div>
                </div>
              </div>
            </div>
            <div class="${UiClasses.card} p-4">
              <h3 class="text-sm font-semibold text-gray-900 dark:text-white mb-4">{{ t('data.byProvider') }}</h3>
              <div v-if="providerDonutData.length === 0"
                   class="text-xs text-gray-400 dark:text-gray-400 py-8 text-center">{{ t('data.noData') }}</div>
              <donut-chart v-else :data="providerDonutData" :size="150" :thickness="24"></donut-chart>
            </div>

            <!-- Per-session usage breakdown -->
            <div class="${UiClasses.card} p-4">
              <h3 class="text-sm font-semibold text-gray-900 dark:text-white mb-4">{{ t('data.sessionUsage') }}</h3>
              <div v-if="perSessionSorted.length === 0"
                   class="text-xs text-gray-400 dark:text-gray-400 py-8 text-center">{{ t('data.noData') }}</div>
              <div v-else class="space-y-3">
                <div v-for="s in perSessionSorted" :key="s.session_id">
                  <div class="flex items-center justify-between gap-2 mb-1">
                    <span class="flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-300 min-w-0">
                      <i data-lucide="message-square" class="w-3 h-3 shrink-0 text-primary"></i>
                      <span class="truncate" :title="s.title || s.session_id">{{ s.title || s.session_id }}</span>
                    </span>
                    <span class="text-xs text-gray-500 shrink-0 whitespace-nowrap">{{ formatNumber(s.input || 0) }} · {{ s.requests }} {{ t('data.requestsUnit') }} · {{ s.hit_rate || 0 }}%</span>
                  </div>
                  <div class="h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
                    <div class="h-full rounded-full transition-all duration-300"
                         :style="{ width: sessionBarWidth(s) + '%', background: chartColor }"></div>
                  </div>
                </div>
              </div>
            </div>

            <!-- Daily activity heatmap (GitHub-style compact calendar) -->
            <div class="${UiClasses.card} p-4 relative" ref="activityCard">
              <div class="flex items-center justify-between gap-2 mb-3">
                <h3 class="text-sm font-semibold text-gray-900 dark:text-white">{{ t('data.dailyActivity') }}</h3>
                <div class="flex items-center gap-1 text-[10px] text-gray-400 dark:text-gray-400">
                  <span>{{ t('data.less') }}</span>
                  <span v-for="lv in [0,1,2,3,4]" :key="'lg-'+lv"
                        class="w-2.5 h-2.5 rounded-full"
                        :class="lv === 0 ? 'bg-gray-100 dark:bg-gray-700/60' : ''"
                        :style="lv > 0 ? { background: 'rgb(var(--primary-rgb) / ' + [0,0.25,0.45,0.7,1][lv] + ')' } : {}"></span>
                  <span>{{ t('data.more') }}</span>
                </div>
              </div>
              <div v-if="!activityHasData"
                   class="flex flex-col items-center justify-center py-10 text-center">
                <i data-lucide="calendar-x-2" class="w-8 h-8 text-gray-300 dark:text-gray-600 mb-3"></i>
                <span class="text-xs text-gray-400 dark:text-gray-400">{{ t('data.noData') }}</span>
              </div>
              <div v-else class="inline-block">
                <!-- Calendar grid: rows = weeks, columns = weekday (Sun..Sat) -->
                <div class="grid gap-1 mb-1.5 text-[10px] text-gray-400 dark:text-gray-400 text-center"
                     style="grid-template-columns: repeat(7, 1.75rem)">
                  <span v-for="(d, i) in weekdayLabels" :key="'wd-'+i">{{ d }}</span>
                </div>
                <div class="space-y-1">
                  <div v-for="(week, wi) in activityWeeks" :key="'wk-'+wi"
                       class="grid gap-1" style="grid-template-columns: repeat(7, 1.75rem)">
                    <div v-for="(cell, di) in week" :key="'wc-'+wi+'-'+di"
                         class="w-7 h-7 rounded-md cursor-default transition-colors"
                         :class="[cell === null ? 'opacity-0 pointer-events-none' : '', (cell && activityLevel(cell.input) === 0) ? 'bg-gray-100 dark:bg-gray-700/60' : '']"
                         :style="cell && activityLevel(cell.input) > 0 ? { background: 'rgb(var(--primary-rgb) / ' + [0,0.25,0.45,0.7,1][activityLevel(cell.input)] + ')' } : {}"
                         @mouseenter="onActivityHover($event, cell)"
                         @mouseleave="activityHover = null"></div>
                  </div>
                </div>
              </div>
              <!-- Heatmap tooltip -->
              <div v-if="activityHover"
                   class="absolute z-10 pointer-events-none px-3 py-2 rounded-lg bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 shadow-lg text-xs w-44"
                   :style="{ left: activityHover.x + 'px', top: activityHover.y + 'px' }">
                <div class="font-semibold text-gray-900 dark:text-white mb-1.5">{{ activityHover.date }}</div>
                <div class="flex items-center justify-between gap-4">
                  <span class="flex items-center gap-1.5 ${UiClasses.statLabel}">
                    <span class="w-1.5 h-1.5 rounded-full" :style="{ background: chartColor }"></span>
                    {{ t('data.inputTokens') }}
                  </span>
                  <span class="${UiClasses.statValue}">{{ formatNumber(activityHover.input) }}</span>
                </div>
              </div>
            </div>
          </div>
          </template>
          </template>
        </div>

        <!-- Memory entry edit modal -->
        <base-modal v-model="memEditVisible" :title="t('memory.editTitle') || 'Edit Memory'"
                    width-class="max-w-[540px]" body-class="p-5 space-y-4" @close="closeMemEdit">
          <div>
            <label class="block text-xs ${UiClasses.statLabel} mb-1">{{ t('memory.entryType') || 'Type' }}</label>
            <select v-model="memEditForm.entry_type" class="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-900 dark:text-white">
              <option value="fact">{{ memTypeLabel('fact') }}</option>
              <option value="decision">{{ memTypeLabel('decision') }}</option>
              <option value="preference">{{ memTypeLabel('preference') }}</option>
              <option value="pattern">{{ memTypeLabel('pattern') }}</option>
              <option value="insight">{{ memTypeLabel('insight') }}</option>
              <option value="procedure">{{ memTypeLabel('procedure') }}</option>
              <option value="summary">{{ memTypeLabel('summary') }}</option>
              <option value="lesson">{{ memTypeLabel('lesson') }}</option>
            </select>
          </div>
          <div>
            <label class="block text-xs ${UiClasses.statLabel} mb-1">{{ t('memory.topic') || 'Topic' }}</label>
            <input v-model="memEditForm.topic" type="text" class="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-900 dark:text-white" />
          </div>
          <div>
            <label class="block text-xs ${UiClasses.statLabel} mb-1">{{ t('memory.content') || 'Content' }}</label>
            <textarea v-model="memEditForm.content" rows="4" class="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-900 dark:text-white"></textarea>
          </div>
          <div>
            <label class="block text-xs ${UiClasses.statLabel} mb-1">{{ t('memory.tags') || 'Tags' }}</label>
            <input v-model="memEditForm.tags" type="text" class="w-full px-3 py-2 text-sm bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-900 dark:text-white" />
            <p class="mt-1 text-[11px] text-gray-400">{{ t('memory.tagsHint') || 'Comma-separated tags' }}</p>
          </div>
          <div>
            <label class="block text-xs ${UiClasses.statLabel} mb-1">{{ t('memory.importance') || 'Importance' }}: {{ memEditForm.importance }}</label>
            <input v-model.number="memEditForm.importance" type="range" min="0" max="1" step="0.05" class="w-full" />
          </div>
          <template #footer>
            <div class="flex items-center justify-end gap-2">
              <button @click="closeMemEdit" class="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700">
                {{ t('common.cancel') || 'Cancel' }}
              </button>
              <button @click="saveMemoryEntry" :disabled="memEditSaving" class="px-4 py-2 text-sm font-medium bg-primary text-white rounded-lg hover:bg-primary-dark disabled:opacity-50">
                {{ memEditSaving ? (t('common.saving') || 'Saving...') : (t('memory.save') || 'Save') }}
              </button>
            </div>
          </template>
        </base-modal>

      </div>
    </div>
  `,
  
  data() {
    return {
      activeTab: localStorage.getItem('boarai-tab-data') || 'usageStats',
      
      // Only the usage tab needs the payload. Its views already handle missing values.
      stats: {},
      statsLoading: false,
      statsError: false,
      statRange: 'today',
      activityHover: null,
      
      // Agent management state
      agentSearchQuery: '',
      agentList: [], teamSkills: [], teamActivity: [], roleTab: 'profile',
      agentLoading: true,
      agentSaving: false,
      agentNameError: '',
      // Serialized form as last loaded/saved — drives the "unsaved" badge and
      // the discard guard when switching agents.
      agentSnapshot: '',
      // Tool picker for "allowed tools" (live catalogue from GET /api/tools)
      toolList: [],
      toolLoading: false,
      toolSearch: '',

      // Memory management state
      memStats: { by_type: {} },
      memSort: 'updated_at',
      memTimer: null,
      memExpanded: new Set(),
      memQuery: '',
      memError: '',
      memEntries: [],
      memPod: '',
      memPods: ['pod://global'],
      memTotal: 0, showMemoryFilters: false,
      memOffset: 0,
      memLimit: 50,
      memRequest: 0,
      memSearch: '',
      memTypeFilter: '',
      memLoading: false,
      memEditVisible: false,
      memEditSaving: false,
      memEditForm: { entry_id: '', pod_uri: '', topic: '', content: '', entry_type: 'fact', tags: '', importance: 0.5 },
      stagingList: [],
      stagingCount: 0,
      autoConfirmedCount: 0,

      // Recycle bin state
      trashList: [],
      trashStats: { total: 0, by_type: {} },
      trashFilter: '',
      trashLoading: false,
      isNewAgent: false,
      selectedAgent: null,
      agentIconOptions: AGENT_ICON_OPTIONS, mobileEditor: false,
      agentForm: this.getEmptyForm(),
      // User profile
      userContent: '', savedOwner: '',
      ownerSaving: false,
      ownerSaved: false,
      ownerLoadError: false,
      ownerLoading: false,
    };
  },
  
  beforeMount() {
    this._visited = new Set();
    this.loadDataTab(this.activeTab);
  },

  beforeUnmount() {
    clearTimeout(this.memTimer);
    ++this.memRequest;
    this._statsController?.abort();
  },

  // Icons hydrate automatically via app.js MutationObserver (childList + attr).

  watch: {
    showToolPicker(show) {
      if (show && !this.toolLoading && !this.toolList?.length) this.loadTools();
    },
    // Unified range selector refetches range-filtered breakdowns
    statRange() {
      this.fetchStats();
    },
    // Clear the inline name error as soon as the user fixes the input —
    // otherwise the red hint stays until the next save attempt.
    'agentForm.name'() {
      this.agentNameError = '';
    },
  },

  computed: {
    memTypes() {
      const order = ['fact', 'decision', 'preference', 'insight', 'procedure', 'lesson', 'summary', 'pattern'];
      return [...new Set(['', ...order.filter(key => this.memStats.by_type[key]),
                         ...Object.keys(this.memStats.by_type), this.memTypeFilter])];
    },
    memCount() {
      return Object.values(this.memStats.by_type).reduce((a, b) => a + b, 0);
    },
    memFilterKey() {
      return JSON.stringify([this.memPod, this.memSearch.trim(), this.memTypeFilter, this.memSort]);
    },
    tabs() {
      return ['ownerSettings', 'roleManagement', 'memoryManagement', 'recycleBin', 'usageStats']
        .map(id => ({ id, label: this.t('data.' + id) }));
    },
    chartColor() {
      return window.UiKit ? window.UiKit.primaryHex() : '#2563eb';
    },
    statRanges() {
      return [
        { id: 'today', label: this.t('data.rangeToday') || 'Today' },
        { id: '7d', label: this.t('data.range7d') || '7D' },
        { id: '30d', label: this.t('data.range30d') || '30D' },
      ];
    },
    tokenChartData() {
      return this.usageSeries(this.stats.trend_today, this.stats.trend_30d);
    },
    cacheRateChartData() {
      return this.usageSeries(this.stats.trend_today_rate, this.stats.cache_trend_30d);
    },
    perSessionSorted() {
      return (this.stats.per_session || [])
        .slice()
        .sort((x, y) => (y.input || 0) - (x.input || 0))
        .slice(0, 8);
    },
    weekdayLabels() {
      return [
        this.t('data.wdSun'), this.t('data.wdMon'), this.t('data.wdTue'),
        this.t('data.wdWed'), this.t('data.wdThu'), this.t('data.wdFri'),
        this.t('data.wdSat'),
      ];
    },
    activityMax() {
      return Math.max(...(this.stats.daily_activity || []).map(d => d.input || 0), 1);
    },
    activityHasData() {
      return (this.stats.daily_activity || []).some(d => (d.input || 0) > 0);
    },
    activityWeeks() {
      const list = this.stats.daily_activity || [];
      if (list.length === 0) return [];
      const byDate = {};
      list.forEach(d => { byDate[d.date] = d; });
      const weeks = [];
      let week = null;
      const cur = new Date(list[0].date + 'T00:00:00Z');
      const end = new Date(list[list.length - 1].date + 'T00:00:00Z');
      while (cur <= end) {
        const dow = cur.getUTCDay();
        if (dow === 0 || week === null) {
          week = new Array(7).fill(null);
          weeks.push(week);
        }
        const key = cur.toISOString().slice(0, 10);
        week[dow] = byDate[key] || { date: key, input: 0, requests: 0, cost_usd: 0 };
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
      return weeks;
    },
    providerDonutData() {
      const palette = ['#2563eb','#0891b2','#10b981','#6366f1','#f59e0b','#64748b','#0ea5e9','#8b5cf6'];
      const providers = this.stats.per_provider || [];
      const visible = providers.length > 8 ? providers.slice(0, 7) : providers;
      const items = visible.map((p, i) => ({
        label: this.providerLabel(p.provider), value: p.input, color: palette[i],
      }));
      if (providers.length > 8) {
        items.push({
          label: this.t('data.otherProviders'),
          value: providers.slice(7).reduce((sum, p) => sum + p.input, 0),
          color: palette[7],
        });
      }
      return items;
    },
    hasUsage() {
      const s = this.stats || {}, r = s.range || {};
      return Boolean(r.requests || r.input || r.completion || s.tokens?.total || s.per_model?.length ||
        s.per_provider?.length || s.per_session?.length || s.daily_activity?.some(day => day.requests || day.input || day.completion));
    },
    statRangeLabel() {
      const r = (this.statRanges || []).find(x => x.id === this.statRange);
      return r ? r.label : '';
    },
    filteredAgents() {
      const q = this.agentSearchQuery.toLowerCase().trim();
      return this.agentList.filter(a => [a.name,a.description].join(' ').toLowerCase().includes(q)).sort((a,b)=>Number(b.is_default)-Number(a.is_default));
    },
    /** True when the editor holds edits that are not on disk yet. */
    agentDirty() {
      if (!this.selectedAgent) return false;
      return JSON.stringify(this.agentForm) !== this.agentSnapshot;
    },
    deleteAgentTooltip() {
      if (this.agentList.length <= 1) {
        return this.t('agents.lastAgent') || 'At least one agent must remain';
      }
      return this.t('agents.deleteAgent') || 'Delete agent';
    },
    showToolPicker() {
      return this.activeTab === 'roleManagement' && !!this.selectedAgent && !this.isAllTools;
    },
    selectedTools() {
      return new Set(this.agentForm.zone2_tool_names);
    },
    /** "*" = every tool, including ones registered later. */
    isAllTools() {
      return this.selectedTools.has('*');
    },
    filteredTools() {
      const q = this.toolSearch.trim().toLowerCase();
      if (!q) return this.toolList;
      return this.toolList.filter(t =>
        t.name.toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q)
      );
    },
    groupedTools() {
      const groups = new Map();
      for (const tool of this.filteredTools) {
        const key = tool.extension || '__core';
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: tool.extension || (this.t('agents.coreTools') || 'Core'),
            tools: [], count: 0,
          });
        }
        const group = groups.get(key);
        group.tools.push(tool);
        if (this.selectedTools.has(tool.name)) group.count++;
      }
      return Array.from(groups.values());
    },
  },
  
  async beforeRouteLeave(to) {
    if (to?.meta?.bare) return true;
    if (this.savedOwner !== this.userContent && !window.confirm(this.t('interface.discardProfile'))) return false;
    return this.confirmDiscardIfDirty();
  },

  methods: {
    switchDataTab(tabId) {
      this.activeTab = tabId;
      localStorage.setItem('boarai-tab-data', tabId);
      this.loadDataTab(tabId);
    },

    loadDataTab(tab) {
      if (tab === 'memoryManagement') return this.loadMemoryData();
      if (tab === 'recycleBin') return this.loadTrash();
      if (tab === 'usageStats') return this.fetchStats();
      // Keep edits intact when returning to the form, including during its first load.
      if (this._visited.has(tab)) return;
      this._visited.add(tab);
      if (tab === 'ownerSettings') return this.loadOwnerSettings();
      if (tab === 'roleManagement') return this.loadAgents();
    },

    providerLabel(name) {
      if (name === 'unknown') return this.t('data.unknownProvider');
      return name === 'ambiguous' ? this.t('data.ambiguousProvider') : name;
    },

    usageSeries(hourly = [], daily = []) {
      if (this.statRange === 'today') {
        return hourly.map((value, i) => ({
          value, label: i % 4 === 0 ? i + 'h' : '', tooltip: i + ':00',
        }));
      }
      const values = daily.slice(this.statRange === '7d' ? -7 : -30);
      const dates = (this.stats.daily_activity || []).slice(-values.length);
      return values.map((value, i) => {
        const date = dates[i]?.date || '';
        const show = values.length <= 7 || i % 5 === 0 || i === values.length - 1;
        return { value, label: show ? date.slice(5).replace('-', '/') : '', tooltip: date };
      });
    },

    async fetchStats() {
      this.statsLoading = true;
      this.statsError = false;
      this.activityHover = null;
      this._statsController?.abort();
      const controller = this._statsController = new AbortController();
      try {
        const r = await fetch(`/api/monitoring/stats?range=${encodeURIComponent(this.statRange)}`, { signal: controller.signal });
        const body = await r.json();
        if (controller.signal.aborted) return;
        if (!r.ok || !body?.success || !body.data?.range) throw new Error('Invalid stats response');
        this.stats = body.data;
      } catch (error) {
        if (controller.signal.aborted) return;
        this.statsError = true;
        console.error('Failed to fetch stats:', error);
      } finally {
        if (!controller.signal.aborted) this.statsLoading = false;
      }
    },

    async clearUsageStats() {
      const store = window.BoarAiStore;
      const message = this.t('data.clearStatsConfirm')
        || 'Permanently clear all token usage statistics? This cannot be undone.';
      const confirmed = store?.actions?.confirm
        ? await store.actions.confirm({
            title: this.t('data.clearStats') || 'Clear Stats',
            message,
            confirmText: this.t('data.clearStats') || 'Clear',
            cancelText: this.t('common.cancel') || 'Cancel',
            type: 'danger',
          })
        : confirm(message);
      if (!confirmed) return;
      try {
        const r = await fetch('/api/monitoring/stats/clear', { method: 'POST' });
        const body = await r.json().catch(() => ({}));
        if (!r.ok || body.success === false) {
          throw new Error((body.error && body.error.message) || String(r.status));
        }
        store?.actions?.success?.(this.t('data.statsCleared') || 'Usage statistics cleared');
        await this.fetchStats();
      } catch (e) {
        console.error('Clear usage stats failed:', e);
        store?.actions?.error?.(String(e.message || e));
      }
    },
    
    modelBarWidth(m) {
      const list = this.stats.per_model || [];
      const max = Math.max(...list.map(x => x.input || 0), 1);
      return Math.max(2, Math.round((m.input || 0) / max * 100));
    },

    sessionBarWidth(s) {
      const max = Math.max(...this.perSessionSorted.map(x => x.input || 0), 1);
      return Math.max(2, Math.round((s.input || 0) / max * 100));
    },

    activityLevel(input) {
      if (!input || input <= 0) return 0;
      const ratio = input / this.activityMax;
      if (ratio > 0.75) return 4;
      if (ratio > 0.5) return 3;
      if (ratio > 0.25) return 2;
      return 1;
    },

    onActivityHover(e, cell) {
      if (!cell) return;
      const wrap = this.$refs.activityCard;
      if (!wrap) return;
      const cr = e.target.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      let x = cr.left - wr.left + cr.width / 2 - 88;
      x = Math.min(Math.max(x, 4), wr.width - 180);
      const y = cr.top - wr.top - 86;
      this.activityHover = {
        date: cell.date,
        input: cell.input || 0,
        requests: cell.requests || 0,
        cost_usd: cell.cost_usd || 0,
        x,
        y: Math.max(y, 4),
      };
    },

    exactTokens(num) {
      return Number(num).toLocaleString('en-US');
    },

    formatNumber(num) {
      return window.UiKit.formatNumber(num);
    },

    // ==================== Agent Management Methods ====================

    getEmptyForm() {
      return {
        name: '',
        avatar: 'bot',
        zone1_identity: '',
        zone1_rules: '',
        description: '', model: '', knowledge: '', skills: [], delegatable: false, max_tool_calls: 0,
        zone2_tool_names: [],
        // Security (tool/path bounds only — approval is per-session)
        allowed_paths_text: '',
      };
    },

    formatDate(isoStr) {
      if (!isoStr) return '';
      try {
        const d = new Date(isoStr);
        const now = new Date();
        const diffMs = now - d;
        const diffMin = Math.floor(diffMs / 60000);
        if (diffMin < 1) return this.t('common.justNow');
        if (diffMin < 60) return this.t('common.minAgo', { minutes: diffMin });
        return d.toLocaleDateString();
      } catch {
        return isoStr;
      }
    },

    formatDateTime(isoStr) {
      if (!isoStr) return '';
      try {
        const d = new Date(isoStr);
        if (isNaN(d.getTime())) return isoStr;
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      } catch {
        return isoStr;
      }
    },

    // Map a pod URI to its on-disk file path (for display)
    memPodPath(podUri) {
      if (!podUri) return '';
      if (podUri === 'pod://global') return '.boarai/memory/global.json';
      const m = podUri.match(/^pod:\/\/([^/]+)\/(.+)$/);
      if (!m) return podUri;
      const kind = m[1];
      const id = m[2];
      switch (kind) {
        case 'session': return `.boarai/sessions/${id}/memory.json`;
        case 'agent': return `.boarai/agents/${id}/memory.json`;
        case 'shared': return `.boarai/memory/shared/${id}.json`;
        case 'skill': return `.boarai/memory/skills/${id}.json`;
        default: return podUri;
      }
    },

    async copyPodUri(entry) {
      const text = entry.pod_uri || '';
      try {
        await navigator.clipboard.writeText(text);
        window.BoarAiStore?.actions?.success(this.t('memory.podCopied') || 'Pod URI copied');
      } catch {
        window.prompt('Pod URI', text);
      }
    },

    async loadTools() {
      this.toolLoading = true;
      try {
        const res = await fetch('/api/tools');
        const result = await res.json();
        if (result.success) {
          this.toolList = (result.data && result.data.tools) || [];
        } else {
          console.error('Failed to load tools:', result.error);
        }
      } catch (e) {
        console.error('Failed to load tools:', e);
      } finally {
        this.toolLoading = false;
      }
    },

    toggleToolGroup(tools, checked) {
      const names = new Set(this.selectedTools);
      for (const {name} of tools) {
        if (checked) names.add(name);
        else names.delete(name);
      }
      this.agentForm.zone2_tool_names = [...names];
    },

    toggleAllTools(checked) {
      this.toolSearch = '';
      this.agentForm.zone2_tool_names = checked ? ['*'] : [];
    },

    toggleTool(name) {
      const tools = this.agentForm.zone2_tool_names;
      const index = tools.indexOf(name);
      if (index < 0) tools.push(name);
      else tools.splice(index, 1);
    },

    async loadAgents() {
      this.agentLoading = true;
      try {
        const res = await fetch('/api/agents?team=1');
        const result = await res.json();
        if (result.success) {
          this.teamSkills = result.data.skills || [];
          this.teamActivity = result.data.activity || [];
          this.agentList = result.data.agents || [];
          if (!this.selectedAgent && this.agentList.length) this.selectAgent(this.agentList.find(a=>a.is_default) || this.agentList[0]);
        } else {
          console.error('Failed to load agents:', result.error);
          window.BoarAiStore?.actions?.error(this.t('notifications.loadFailed'));
        }
      } catch (e) {
        console.error('Failed to load agents:', e);
        window.BoarAiStore?.actions?.error(this.t('notifications.loadFailed'));
      } finally {
        this.agentLoading = false;
      }
    },

    applyRoleTemplate(key) {
      const read = ['file_read','file_search','file_glob','file_grep'];
      const tools = {reviewer:read, developer:[...read,'file_write','file_edit'], researcher:['web_search','web_fetch'], analyst:read};
      Object.assign(this.agentForm, {name:this.t('agents.'+key), description:this.t('agents.'+key+'Hint'),
        zone1_rules:this.t('agents.'+key+'Rules'), zone2_tool_names:tools[key] || []});
    },

    selectAgent(agent) {
      this.roleTab = 'profile';
      this.isNewAgent = false;
      this.agentNameError = '';
      this.toolSearch = '';
      this.selectedAgent = agent;
      const tools = agent.zone2_tool_names;
      this.agentForm = {
        description: agent.description || '', model: agent.model || '', knowledge: agent.knowledge || '',
        max_tool_calls: agent.max_tool_calls || 0, skills: [...(agent.skills || [])], delegatable: !!agent.delegatable,
        name: agent.name,
        avatar: agent.avatar || 'bot',
        zone1_identity: agent.zone1_identity || '',
        zone1_rules: agent.zone1_rules || '',
        zone2_tool_names: !Array.isArray(tools) || tools.includes('*') ? ['*'] : [...new Set(tools.filter(Boolean))],
        allowed_paths_text: (agent.allowed_paths || []).join('\n'),
      };
      this.agentSnapshot = JSON.stringify(this.agentForm);
    },

    async createNewAgent() {
      if (!(await this.confirmDiscardIfDirty())) return;
      this.roleTab = 'profile';
      this.isNewAgent = true;
      this.agentNameError = '';
      this.mobileEditor = true;
      this.selectedAgent = { name: '', is_default: false };
      this.agentForm = this.getEmptyForm();
      this.agentSnapshot = JSON.stringify(this.agentForm);
    },

    /**
     * Switching agents throws away the current form, so ask first when it has
     * unsaved edits. Returns false when the switch must be aborted.
     */
    async confirmDiscardIfDirty() {
      if (!this.agentDirty) return true;
      const discard = window.BoarAiStore?.actions?.confirm
        ? await window.BoarAiStore.actions.confirm({
            title: this.t('agents.unsavedTitle') || 'Unsaved changes',
            message: this.t('agents.unsavedDiscard') || 'Discard the unsaved changes to this agent?',
            confirmText: this.t('common.discard') || 'Discard',
            cancelText: this.t('common.cancel') || 'Cancel',
            type: 'warning',
          })
        : window.confirm(this.t('agents.unsavedDiscard') || 'Discard the unsaved changes to this agent?');
      return !!discard;
    },

    async onSelectAgent(agent) {
      if (!this.isNewAgent && agent.name === this.selectedAgent?.name) { this.mobileEditor = true; return; }
      if (!(await this.confirmDiscardIfDirty())) return;
      this.mobileEditor = true;
      this.selectAgent(agent);
    },

    async saveAgent() {
      if (this.agentSaving) return;
      const name = (this.agentForm.name || '').trim();
      this.agentNameError = '';
      if (!name) {
        this.agentNameError = this.t('agents.nameRequired');
        window.BoarAiStore?.actions?.warning(this.t('agents.nameRequired'));
        return;
      }
      if (!AGENT_NAME_RE.test(name)) {
        this.agentNameError = this.t('agents.nameInvalid') || 'Use letters, digits, "_" or "-" only';
        window.BoarAiStore?.actions?.warning(this.agentNameError);
        return;
      }
      if (this.isNewAgent && this.agentList.some(a => a.name === name)) {
        this.agentNameError = this.t('agents.nameExists') || 'An agent with this name already exists';
        window.BoarAiStore?.actions?.warning(this.agentNameError);
        return;
      }
      this.agentSaving = true;
      try {
        const payload = { ...this.agentForm, name, max_tool_calls: this.agentForm.max_tool_calls || 0 };
        // The picker owns the tool array; an empty selection means "no tools",
        // which the UI warns about explicitly. Paths are one glob per line.
        payload.allowed_paths = payload.allowed_paths_text
          ? payload.allowed_paths_text.split('\n').map(s => s.trim()).filter(Boolean)
          : [];
        delete payload.allowed_paths_text;

        const method = this.isNewAgent ? 'POST' : 'PUT';
        const url = this.isNewAgent ? '/api/agents' : `/api/agents/${encodeURIComponent(this.selectedAgent.name)}`;
        const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const result = await res.json();
        if (result.success) {
          window.BoarAiStore?.actions?.success(
            this.isNewAgent ? this.t('notifications.agentCreated') : this.t('notifications.agentUpdated')
          );
          const saved = result.data;
          const index = this.agentList.findIndex(a => a.name === saved.name);
          this.agentList.splice(index < 0 ? this.agentList.length : index, index < 0 ? 0 : 1, saved);
          this.selectAgent(saved);
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.saveFailed'));
        }
      } catch (e) {
        console.error('Save agent failed:', e);
        window.BoarAiStore?.actions?.error(this.t('notifications.saveFailed'));
      } finally {
        this.agentSaving = false;
      }
    },

    async deleteAgent(agent) {
      if (!agent?.name) {
        console.error('deleteAgent: agent name is empty', agent);
        window.BoarAiStore?.actions?.error(this.t('notifications.deleteFailed'));
        return;
      }
      // The backend refuses to delete the last remaining agent.
      if (this.agentList.length <= 1) {
        window.BoarAiStore?.actions?.warning(this.t('agents.lastAgent'));
        return;
      }

      const ask = (options) => (window.BoarAiStore?.actions?.confirm
        ? window.BoarAiStore.actions.confirm(options)
        : Promise.resolve(window.confirm(`${options.title}\n${options.message}`)));

      // Non-destructive question first: the final dialog must be the one that
      // can actually abort. (Asking "delete?" first and then "distill?" left
      // the user with no way out on the second dialog.)
      const distill = await ask({
        title: this.t('agents.distillTitle') || 'Extract memory?',
        message: this.t('agents.distillMessage', { name: agent.name }),
        confirmText: this.t('delete.distillOption') || 'Distill & Delete',
        cancelText: this.t('delete.normalOption') || 'Normal Delete',
        type: 'info',
      });

      const confirmed = await ask({
        title: this.t('agents.deleteConfirmTitle'),
        message: this.t('agents.deleteConfirmMessage', { name: agent.name }),
        confirmText: this.t('common.delete') || 'Delete',
        cancelText: this.t('common.cancel') || 'Cancel',
        type: 'danger',
      });
      if (!confirmed) return;

      try {
        const url = `/api/agents/${encodeURIComponent(agent.name)}${distill ? '?distill=true' : ''}`;
        const res = await fetch(url, { method: 'DELETE' });
        const result = await res.json();
        if (result.success) {
          const label = distill ? this.t('notifications.distillDeleteQueued') : this.t('notifications.agentDeleted');
          window.BoarAiStore?.actions?.success(label);
          if (this.selectedAgent?.name === agent.name) {
            this.selectedAgent = null;
            this.isNewAgent = false;
          }
          await this.loadAgents();
          // The backend hands the default flag to a remaining agent; select it
          // so the editor never sits on a stale/deleted record.
          const next = this.agentList.find(a => a.is_default) || this.agentList[0];
          if (!this.selectedAgent && next) this.selectAgent(next);
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.deleteFailed'));
        }
      } catch (e) {
        console.error('Delete agent failed:', e);
        window.BoarAiStore?.actions?.error(this.t('notifications.deleteFailed'));
      }
    },

    async setAsDefault(agent) {
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agent.name)}/default`, { method: 'PUT' });
        const result = await res.json();
        if (result.success) {
          window.BoarAiStore?.actions?.success(this.t('notifications.defaultSet'));
          this.agentList.forEach(a => { a.is_default = a.name === agent.name; });
          this.selectedAgent.is_default = true;
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.saveFailed'));
        }
      } catch (e) {
        console.error('Set default failed:', e);
        window.BoarAiStore?.actions?.error(this.t('notifications.saveFailed'));
      }
    },

    // ── User Profile ──

    async loadOwnerSettings() {
      if (this.savedOwner !== this.userContent && !window.confirm(this.t('interface.reloadProfile'))) return;
      this.ownerLoading = true;
      try {
        const res = await fetch('/api/owner');
        const result = await res.json();
        if (!result.success || !result.data) throw new Error('Owner data unavailable');
        this.savedOwner = this.userContent = result.data.content || '';
        this.ownerLoadError = false;
      } catch (e) {
        console.warn('Failed to load user profile:', e);
        this.ownerLoadError = true;
      } finally {
        this.ownerLoading = false;
      }
    },

    async saveOwnerSettings() {
      this.ownerSaving = true;
      this.ownerSaved = false;
      try {
        const res = await fetch('/api/owner', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: this.userContent }),
        });
        const result = await res.json();
        if (result.success) {
          this.savedOwner = this.userContent;
          this.ownerSaved = true;
          setTimeout(() => { this.ownerSaved = false; }, 2000);
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.failedToSave'));
        }
      } catch (e) {
        console.error('Save user profile failed:', e);
        window.BoarAiStore?.actions?.error(this.t('notifications.saveOwnerFailed'));
      } finally {
        this.ownerSaving = false;
      }
    },

    // ── Memory Management ──

    async loadMemoryData() {
      await Promise.all([this.searchMemory(this.memOffset), this.loadStaging()]);
    },

    async loadStaging() {
      try {
        const staging = await window.BoarAiStore.api.getMemoryStaging();
        this.stagingList = staging?.insights || [];
        this.stagingCount = this.stagingList.filter(i => i.status !== 'confirmed').length;
        this.autoConfirmedCount = this.stagingList.length - this.stagingCount;
      } catch (e) {
        window.BoarAiStore?.actions?.error(e.message);
      }
    },

    memoryScopeLabel(pod, compact = false) {
      if (pod === 'pod://global') return this.t('memory.global');
      const match = pod.match(/^pod:\/\/shared\/learn-(user|project|role)-(.+)$/);
      if (!match) return pod;
      const id = match[2];
      return this.t('memory.' + match[1]) + ' · ' + (compact && id.length > 8 ? id.slice(0, 8) + '…' : id);
    },

    queueMemorySearch(event) {
      if (event.isComposing) return;
      clearTimeout(this.memTimer);
      ++this.memRequest;
      this.memTimer = setTimeout(() => this.searchMemory(), 220);
    },

    resetMemoryFilters() {
      this.memSearch = this.memPod = this.memTypeFilter = '';
      this.searchMemory();
    },

    async searchMemory(offset = 0) {
      clearTimeout(this.memTimer);
      const request = ++this.memRequest;
      this.memLoading = true;
      this.memError = '';
      try {
        const data = await window.BoarAiStore.api.getMemoryEntries({
          pod: this.memPod, text: this.memSearch.trim(), entry_type: this.memTypeFilter,
          limit: this.memLimit, offset, sort: this.memSort,
        });
        if (request !== this.memRequest) return;
        if (offset > 0 && offset >= data.total) {
          return this.searchMemory(Math.floor(Math.max(0, data.total - 1) / this.memLimit) * this.memLimit);
        }
        this.memPods = data.pods;
        if (this.memOffset !== offset || this.memQuery !== this.memFilterKey) {
          this.$refs.memRows?.scrollTo(0, 0);
        }
        this.memQuery = this.memFilterKey;
        this.memOffset = offset;
        this.memTotal = data.total;
        this.memEntries = data.entries;
        this.memExpanded.clear();
        this.memStats.by_type = data.entries_by_type;
      } catch (e) {
        if (request !== this.memRequest) return;
        this.memEntries = [];
        this.memTotal = 0;
        this.memStats.by_type = {};
        this.memError = e.message;
        window.BoarAiStore?.actions?.error(e.message);
      } finally {
        if (request === this.memRequest) this.memLoading = false;
      }
    },

    // ---- Memory entry label helpers (i18n) ----

    memTypeLabel(type) {
      const map = {
        fact: '事实', decision: '决策', preference: '偏好', insight: '洞察',
        pattern: '模式', procedure: '流程', summary: '摘要', background: '背景',
        lesson: '教训',
      };
      return (this.currentLanguage === 'zh' ? map[type] : undefined) || type;
    },

    memTagLabel(tag) {
      const map = {
        compressed: '压缩', fact: '事实', decision: '决策', preference: '偏好',
        pattern: '模式', insight: '洞察', procedure: '流程', summary: '摘要',
        background: '背景', lesson: '教训', distilled: '蒸馏', recovered: '已恢复',
        preserved_from_session: '会话留存',
      };
      return (this.currentLanguage === 'zh' ? map[tag] : undefined) || tag;
    },

    // Show tags, excluding the one that duplicates the entry type badge
    memVisibleTags(entry) {
      const type = entry?.entry_type;
      return (entry?.tags || []).filter(t => t && t !== type).slice(0, 5);
    },

    memChannelLabel(ch) {
      const map = { webui: 'WebUI', cli: 'CLI', api: 'API', system: '系统' };
      return (this.currentLanguage === 'zh' ? map[ch] : undefined) || ch;
    },

    // ---- Memory entry edit / delete ----

    editMemoryEntry(entry) {
      this.memEditForm = {
        entry_id: entry.entry_id || '',
        pod_uri: entry.pod_uri || '',
        topic: entry.topic || '',
        content: entry.content || '',
        entry_type: entry.entry_type || 'fact',
        tags: (entry.tags || []).join(', '),
        importance: entry.importance ?? 0.5,
      };
      this.memEditVisible = true;
    },

    closeMemEdit() {
      this.memEditVisible = false;
    },

    async saveMemoryEntry() {
      const form = this.memEditForm;
      if (!form.entry_id) return;
      this.memEditSaving = true;
      try {
        const tags = String(form.tags || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
        const fields = {
          pod: form.pod_uri || undefined,
          topic: form.topic.trim(),
          content: form.content.trim(),
          entry_type: form.entry_type,
          tags,
          importance: Math.max(0, Math.min(1, Number(form.importance) || 0)),
        };
        const result = await window.BoarAiStore.api.updateMemoryEntry(form.entry_id, fields);
        if (result.success) {
          window.BoarAiStore?.actions?.success(this.t('memory.updated') || 'Memory updated');
          this.memEditVisible = false;
          await this.searchMemory(this.memOffset);
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('memory.saveFailed') || 'Update failed');
        }
      } catch (e) {
        console.error('Save memory entry failed:', e);
        window.BoarAiStore?.actions?.error(this.t('memory.saveFailed') || 'Update failed');
      } finally {
        this.memEditSaving = false;
      }
    },

    async deleteMemoryEntry(entry) {
      const contentPreview = (entry.content || '').substring(0, 50);
      const message = (this.t('memory.deleteConfirmMessage') || 'Delete this memory?').replace('{content}', contentPreview);
      const confirmed = window.BoarAiStore?.actions?.confirm
        ? await window.BoarAiStore.actions.confirm({
            title: this.t('memory.deleteTitle') || 'Delete Memory',
            message,
            confirmText: this.t('memory.delete') || 'Delete',
            cancelText: this.t('common.cancel') || 'Cancel',
            type: 'danger',
          })
        : confirm(message);
      if (!confirmed) return;
      try {
        const result = await window.BoarAiStore.api.deleteMemoryEntry(entry.entry_id, entry.pod_uri);
        if (result.success) {
          window.BoarAiStore?.actions?.success(this.t('memory.deleted') || 'Memory deleted');
          await this.searchMemory(this.memOffset);
        } else {
          window.BoarAiStore?.actions?.error(result.error?.message || this.t('memory.deleteFailed') || 'Delete failed');
        }
      } catch (e) {
        console.error('Delete memory entry failed:', e);
        window.BoarAiStore?.actions?.error(this.t('memory.deleteFailed') || 'Delete failed');
      }
    },

    async doConsolidate() {
      try {
        const store = window.BoarAiStore;
        if (store?.api?.consolidateMemory) {
          await store.api.consolidateMemory(this.memPod);
          window.BoarAiStore?.actions?.success(this.t('notifications.consolidationStarted'));
          await this.loadMemoryData();
        }
      } catch (e) {
        window.BoarAiStore?.actions?.error(e.message);
      }
    },

    async confirmStagingItem(item) {
      try {
        const store = window.BoarAiStore;
        if (store?.api?.confirmStaging) {
          await store.api.confirmStaging(item.id);
          window.BoarAiStore?.actions?.success(this.t('notifications.confirmed'));
          await this.loadMemoryData();
        }
      } catch (e) {
        console.error('Confirm staging failed:', e);
      }
    },

    async rejectStagingItem(item) {
      try {
        const store = window.BoarAiStore;
        if (store?.api?.rejectStaging) {
          await store.api.rejectStaging(item.id);
          window.BoarAiStore?.actions?.success(this.t('notifications.rejected'));
          await this.loadMemoryData();
        }
      } catch (e) {
        console.error('Reject staging failed:', e);
      }
    },

    // ── Recycle Bin ──

    async loadTrash() {
      this.trashLoading = true;
      try {
        const store = window.BoarAiStore;
        if (store?.api?.getTrash) {
          const data = await store.api.getTrash(this.trashFilter || undefined);
          this.trashList = data?.entries || [];
          this.trashStats = data?.stats || { total: 0, by_type: {} };
        }
      } catch (e) {
        console.error('Load trash failed:', e);
      } finally {
        this.trashLoading = false;
      }
    },

    async restoreTrashItem(item) {
      try {
        const store = window.BoarAiStore;
        if (store?.api?.restoreTrash) {
          const result = await store.api.restoreTrash(item.trash_id);
          if (result.success) {
            window.BoarAiStore?.actions?.success(this.t('notifications.restored'));
            await this.loadTrash();
          } else {
            window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.restoreFailed'));
          }
        }
      } catch (e) {
        console.error('Restore failed:', e);
      }
    },

    async purgeTrashItem(item) {
      const confirmed = window.BoarAiStore?.actions?.confirm
        ? await window.BoarAiStore.actions.confirm({
            title: this.t('recycleBin.purgeTitle') || 'Permanent Delete',
            message: this.t('recycleBin.purgeConfirmMessage', { name: this.trashItemName(item) }) || `Permanently delete "${this.trashItemName(item)}"? This action cannot be undone.`,
            confirmText: this.t('recycleBin.purge') || 'Permanent Delete',
            cancelText: this.t('common.cancel') || 'Cancel',
            type: 'danger',
          })
        : confirm(this.t('recycleBin.purgeConfirmMessage', { name: this.trashItemName(item) }) || `Permanently delete "${this.trashItemName(item)}"? This action cannot be undone.`);
      if (!confirmed) return;
      try {
        const store = window.BoarAiStore;
        if (store?.api?.purgeTrashItem) {
          await store.api.purgeTrashItem(item.trash_id);
          window.BoarAiStore?.actions?.success(this.t('recycleBin.purged') || 'Purged');
          await this.loadTrash();
        }
      } catch (e) {
        console.error('Purge failed:', e);
      }
    },

    async emptyAllTrash() {
      const confirmed = window.BoarAiStore?.actions?.confirm
        ? await window.BoarAiStore.actions.confirm({
            title: this.t('recycleBin.purgeAllTitle') || 'Empty Recycle Bin',
            message: this.t('recycleBin.purgeAllConfirmMessage') || 'Permanently delete ALL trash entries? This action cannot be undone.',
            confirmText: this.t('recycleBin.purgeAll') || 'Empty Recycle Bin',
            cancelText: this.t('common.cancel') || 'Cancel',
            type: 'danger',
          })
        : confirm(this.t('recycleBin.purgeAllConfirmMessage') || 'Permanently delete ALL trash entries? This action cannot be undone.');
      if (!confirmed) return;
      try {
        const store = window.BoarAiStore;
        if (store?.api?.purgeAllTrash) {
          await store.api.purgeAllTrash();
          window.BoarAiStore?.actions?.success(this.t('recycleBin.allPurged') || 'All trash cleared');
          await this.loadTrash();
        }
      } catch (e) {
        console.error('Empty trash failed:', e);
      }
    },

    async distillTrashItem(item) {
      try {
        const store = window.BoarAiStore;
        if (store?.api?.distillTrashItem) {
          const result = await store.api.distillTrashItem(item.trash_id);
          if (result.success) {
            window.BoarAiStore?.actions?.success(this.t('notifications.distillationQueued'));
            await this.loadTrash();
          } else {
            window.BoarAiStore?.actions?.error(result.error?.message || this.t('notifications.distillFailed'));
          }
        }
      } catch (e) {
        console.error('Distill failed:', e);
      }
    },

    trashItemTitle(item) {
      if (item.type === 'memory') return item.metadata?.topic || item.metadata?.content_preview || item.trash_id;
      if (item.type === 'session') return item.metadata?.title || item.metadata?.session_id || item.original_path?.split('/').pop() || item.trash_id;
      if (item.type === 'agent') return item.original_path?.split('/').pop() || item.trash_id;
      if (item.type === 'file') return item.original_path?.split('/').pop()?.split('__').pop() || item.trash_id;
      return item.trash_id;
    },

    trashItemId(item) {
      if (item.type === 'session') return item.metadata?.session_id || '';
      if (item.type === 'memory') return item.metadata?.entry_id || '';
      return '';
    },

    trashItemName(item) {
      return this.trashItemTitle(item);
    },

    typeLabel(type) {
      const map = { session: 'Session', agent: 'Agent', file: 'File', memory: 'Memory' };
      return this.t('recycleBin.type' + type.charAt(0).toUpperCase() + type.slice(1)) || map[type] || type;
    },

    typeBadgeClass(type) {
      const cls = {
        session: 'bg-primary-100 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300',
        agent: 'bg-primary-100 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300',
        file: 'bg-sun-100 text-sun-700 dark:bg-sun-900/30 dark:text-sun-300',
        memory: 'bg-mint-100 text-mint-700 dark:bg-mint-900/30 dark:text-mint-300',
      };
      return cls[type] || 'bg-gray-100 text-gray-700';
    },

    formatTrashTime(iso) {
      try {
        const d = new Date(iso);
        const now = new Date();
        const diff = now - d;
        if (diff < 60000) return 'Just now';
        if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
        if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
        return Math.floor(diff / 86400000) + 'd ago';
      } catch (e) { return ''; }
    },
  }
};

// Exposed for app.js lazyPage(): a classic script's top-level `const` is
// module-scoped to the script and never becomes a window property.
window.DataPage = DataPage;
