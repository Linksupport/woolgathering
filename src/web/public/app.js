/**
 * Native zero-framework frontend controller for woolgathering Web UI.
 *
 * Security invariants:
 * - Zero `innerHTML` with dynamic data (strict DOM construction + `textContent`).
 * - Relies on `HttpOnly; SameSite=Strict` admin token cookie + explicit
 *   `X-Requested-With: woolgathering-ui` header on all `/admin/api/*` requests.
 * - Hides check-in UI completely for platforms where `checkin.supported !== true`
 *   (e.g., `workbuddy-intl`).
 */

const state = {
  activeTab: 'pool',
  platforms: [],
  pool: null,
  accounts: [],
  keys: [],
  settings: null,
  gatewayUrl: `${location.origin}/v1`,
  activeLoginAccountId: null,
  loginPollTimer: null,
  autoRefreshTimer: null,
  expandedAccounts: new Set(),
  modelsByAccount: new Map(),
  modelsLoadingIds: new Set(),
  modelsProbingIds: new Set(),
  modelsSearchByAccount: new Map(),
  expandedModelKeys: new Set(),
  autoProbedAccounts: new Set()
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else if (v === true) node.setAttribute(k, '')
    else node.setAttribute(k, String(v))
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild)
}

let toastTimer = null
function showToast(message, type = 'ok') {
  const bar = document.getElementById('toast-bar')
  bar.textContent = message
  bar.className = `toast-bar ${type === 'error' ? 'is-error' : 'is-ok'}`
  bar.hidden = false
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    bar.hidden = true
  }, 4500)
}

async function api(path, options = {}) {
  const headers = {
    'X-Requested-With': 'woolgathering-ui',
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers ?? {})
  }
  const res = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`
    throw new Error(msg)
  }
  return data
}

async function copyText(text, successMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text)
    showToast(successMsg, 'ok')
  } catch {
    showToast('复制失败，请手动选中复制', 'error')
  }
}

function confirmAction(title, message, okLabel = '确认') {
  const dialog = document.getElementById('confirm-dialog')
  document.getElementById('confirm-title').textContent = title
  document.getElementById('confirm-message').textContent = message
  document.getElementById('confirm-ok-btn').textContent = okLabel
  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener('close', onClose)
      resolve(dialog.returnValue === 'confirm')
    }
    dialog.addEventListener('close', onClose)
    dialog.showModal()
  })
}

function formatTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function statusBadge(status) {
  const map = {
    active: { text: '当前活跃', cls: 'badge-active' },
    ready: { text: '就绪', cls: 'badge-ok' },
    cooling: { text: '冷却中', cls: 'badge-warn' },
    exhausted: { text: '已耗尽', cls: 'badge-danger' },
    logged_out: { text: '未登录', cls: 'badge-muted' },
    disabled: { text: '已停用', cls: 'badge-muted' },
    error: { text: '查询异常', cls: 'badge-danger' },
    unknown: { text: '待刷新', cls: 'badge-muted' }
  }
  const info = map[status] ?? { text: status || '未知', cls: 'badge-muted' }
  return el('span', { className: `badge ${info.cls}`, text: info.text })
}

function platformDisplayName(platformId) {
  const found = state.platforms.find((p) => p.id === platformId)
  return found ? found.displayName : platformId
}

function renderPool() {
  const pool = state.pool
  const summaryEl = document.getElementById('pool-summary-strip')
  const groupsEl = document.getElementById('pool-groups')
  const historyEl = document.getElementById('switch-history')
  const updatedEl = document.getElementById('pool-updated-at')

  clear(summaryEl)
  clear(groupsEl)
  clear(historyEl)

  if (!pool) return

  updatedEl.textContent = `上次刷新：${formatTime(pool.updatedAt)}`

  const groups = Object.entries(pool.groups ?? {})
  let totalAccounts = 0
  let totalReady = 0
  for (const [, g] of groups) {
    totalAccounts += g.accountCount ?? 0
    totalReady += g.readyCount ?? 0
  }

  summaryEl.append(
    el('div', { className: 'stat-card' }, [
      el('div', { className: 'stat-label', text: '活跃分组数' }),
      el('div', { className: 'stat-value', text: String(groups.length) })
    ]),
    el('div', { className: 'stat-card' }, [
      el('div', { className: 'stat-label', text: '就绪 / 总账号' }),
      el('div', { className: 'stat-value', text: `${totalReady} / ${totalAccounts}` })
    ]),
    el('div', { className: 'stat-card' }, [
      el('div', { className: 'stat-label', text: '当前主力账号' }),
      el('div', { className: 'stat-value', text: pool.activeAccountId || '—' })
    ]),
    el('div', { className: 'stat-card' }, [
      el('div', { className: 'stat-label', text: '自动切号' }),
      el('div', { className: 'stat-value', text: pool.autoSwitch ? '已开启' : '已关闭' })
    ])
  )

  if (groups.length === 0) {
    groupsEl.appendChild(el('div', { className: 'card empty-state', text: '尚未添加账号。请切换到「账号管理」添加并登录。' }))
  } else {
    for (const [groupKey, group] of groups) {
      const card = el('div', { className: 'card group-card' })
      card.append(
        el('div', { className: 'card-header' }, [
          el('h3', { text: `${platformDisplayName(group.platform)} · ${group.unit}` }),
          el('span', { className: 'badge badge-muted', text: groupKey })
        ]),
        el('div', { className: 'group-total' }, [
          document.createTextNode(String(group.total ?? 0)),
          el('span', { className: 'group-unit', text: group.unit })
        ]),
        el('div', { className: 'group-meta' }, [
          el('span', { text: `每日包：${group.daily ?? 0} ${group.unit}` }),
          el('span', { text: `就绪：${group.readyCount}/${group.accountCount}` })
        ])
      )

      if (group.mixedUnits && Array.isArray(group.mixedAccounts) && group.mixedAccounts.length > 0) {
        card.appendChild(
          el('div', {
            className: 'badge badge-warn',
            text: `含 ${group.mixedAccounts.length} 个混合单位账号（已隔离，未计入总计）`
          })
        )
      }

      const denom = group.total > 0 ? group.total : 1
      for (const acc of group.accounts ?? []) {
        const pct = acc.ok && !acc.mixedUnits && group.total > 0
          ? Math.min(100, Math.round((acc.remaining / denom) * 100))
          : 0
        const fillClass = acc.status === 'cooling' || acc.status === 'exhausted'
          ? 'bar-fill is-warn'
          : (acc.ok ? 'bar-fill' : 'bar-fill is-muted')
        const valueLabel = !acc.loggedIn
          ? '未登录'
          : (acc.ok ? `${acc.remaining} ${acc.unit}${acc.mixedUnits ? '（混单位）' : ` (${pct}%)`}` : (acc.reason || '待刷新'))

        const barRow = el('div', { className: 'bar-row' }, [
          el('div', { className: 'bar-head' }, [
            el('span', { text: acc.label && acc.label !== acc.id ? `${acc.label} (${acc.id})` : acc.id }),
            el('span', { className: 'muted', text: valueLabel })
          ]),
          el('div', { className: 'bar-track' }, [
            el('div', { className: fillClass, style: `width: ${pct}%` })
          ])
        ])
        card.appendChild(barRow)
      }

      groupsEl.appendChild(card)
    }
  }

  const history = Array.isArray(pool.history) ? pool.history : []
  if (history.length === 0) {
    historyEl.appendChild(el('div', { className: 'empty-state', text: '暂无故障切换记录' }))
  } else {
    for (const item of history) {
      historyEl.appendChild(
        el('div', { className: 'history-row' }, [
          el('div', { className: 'row-main' }, [
            el('div', { className: 'row-title' }, [
              el('span', { text: `${item.from} → ${item.to}` }),
              item.code ? el('span', { className: 'badge badge-warn', text: item.code }) : null,
              item.model ? el('span', { className: 'badge badge-muted', text: item.model }) : null
            ]),
            el('div', { className: 'row-sub' }, [
              el('span', { text: formatTime(item.at) }),
              item.reason ? el('span', { text: item.reason }) : null
            ])
          ])
        ])
      )
    }
  }
}

function showLoginBanner(accountId, url) {
  state.activeLoginAccountId = accountId
  document.getElementById('login-banner-title').textContent = `账号 ${accountId} 正在等待授权登录...`
  document.getElementById('login-banner-url').textContent = url
  document.getElementById('login-banner-open').href = url
  document.getElementById('login-banner').hidden = false
  startLoginPoll()
}

function hideLoginBanner() {
  state.activeLoginAccountId = null
  document.getElementById('login-banner').hidden = true
  stopLoginPoll()
}

function stopLoginPoll() {
  if (state.loginPollTimer) {
    clearInterval(state.loginPollTimer)
    state.loginPollTimer = null
  }
}

function startLoginPoll() {
  stopLoginPoll()
  state.loginPollTimer = setInterval(async () => {
    if (!state.activeLoginAccountId) {
      stopLoginPoll()
      return
    }
    try {
      const data = await api('/admin/api/accounts')
      state.accounts = data.accounts ?? []
      renderAccounts()
      const target = state.accounts.find((a) => a.id === state.activeLoginAccountId)
      if (!target) {
        hideLoginBanner()
        return
      }
      if (target.loggedIn && !target.pendingLogin?.active) {
        hideLoginBanner()
        showToast(`账号 ${target.id} 登录成功，正在刷新额度...`, 'ok')
        await refreshAll(true)
      }
    } catch {
      // ignore transient poll failures
    }
  }, 2500)
}

function renderAccounts() {
  const listEl = document.getElementById('accounts-list')
  const countEl = document.getElementById('accounts-count-label')
  clear(listEl)
  countEl.textContent = `共 ${state.accounts.length} 个账号`

  if (state.accounts.length === 0) {
    listEl.appendChild(el('div', { className: 'empty-state', text: '还没有账号，请在上方选择平台添加。' }))
    return
  }

  for (const acc of state.accounts) {
    const titleText = acc.label ? `${acc.label}` : acc.id
    const subItems = [
      el('span', { text: `ID: ${acc.id}` }),
      acc.nickname ? el('span', { text: `昵称: ${acc.nickname}` }) : null,
      el('span', { text: acc.loggedIn ? (acc.ok ? `余额: ${acc.remaining} ${acc.unit}` : `余额: ${acc.reason || '待刷新'}`) : '未登录' })
    ]

    if (acc.cooldownUntil > Date.now()) {
      subItems.push(el('span', { text: `冷却至: ${formatTime(acc.cooldownUntil)}` }))
    }

    // Only show check-in status & button for platforms with checkin capability (hidden on workbuddy-intl)
    const supportsCheckin = acc.checkin?.supported === true
    if (supportsCheckin && acc.loggedIn) {
      const ciText = acc.checkin.todayCheckedIn
        ? `今日已签到（连签 ${acc.checkin.streakDays ?? 0} 天）`
        : '今日未签到'
      subItems.push(el('span', { text: ciText }))
    }

    const actions = el('div', { className: 'row-actions' })
    const isExpanded = state.expandedAccounts.has(acc.id)

    if (acc.loggedIn) {
      actions.appendChild(
        el('button', {
          type: 'button',
          className: `btn ${isExpanded ? 'btn-primary' : 'btn-secondary'} btn-sm`,
          text: isExpanded ? '收起模型 ▴' : '模型 ▾',
          onClick: () => {
            if (state.expandedAccounts.has(acc.id)) {
              state.expandedAccounts.delete(acc.id)
              renderAccounts()
            } else {
              state.expandedAccounts.add(acc.id)
              renderAccounts()
              if (!state.modelsByAccount.has(acc.id)) {
                void loadModelsForAccount(acc.id, false)
              }
            }
          }
        })
      )
    }

    if (supportsCheckin && acc.loggedIn && acc.enabled) {
      actions.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: acc.checkin?.todayCheckedIn ? '再检签到' : '手动签到',
          onClick: async () => {
            try {
              const res = await api(`/admin/api/accounts/${encodeURIComponent(acc.id)}/checkin`, { method: 'POST' })
              state.pool = res.pool
              await loadAccountsOnly()
              renderPool()
              renderAccounts()
              showToast(`账号 ${acc.id} 签到结果：${res.outcome?.result || '已执行'}`, 'ok')
            } catch (err) {
              showToast(`签到失败：${err.message}`, 'error')
            }
          }
        })
      )
    }

    actions.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: acc.loggedIn ? '重新登录' : '去登录',
        onClick: async () => {
          try {
            const res = await api(`/admin/api/accounts/${encodeURIComponent(acc.id)}/login`, {
              method: 'POST',
              body: { openBrowser: false }
            })
            if (res.url) {
              showLoginBanner(acc.id, res.url)
              showToast(`已生成 ${acc.id} 登录链接`, 'ok')
            }
            await loadAccountsOnly()
            renderAccounts()
          } catch (err) {
            showToast(`发起登录失败：${err.message}`, 'error')
          }
        }
      })
    )

    actions.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: acc.enabled ? '停用' : '启用',
        onClick: async () => {
          try {
            await api(`/admin/api/accounts/${encodeURIComponent(acc.id)}`, {
              method: 'PATCH',
              body: { enabled: !acc.enabled }
            })
            await refreshAll(false)
            showToast(`已${acc.enabled ? '停用' : '启用'}账号 ${acc.id}`, 'ok')
          } catch (err) {
            showToast(`更新失败：${err.message}`, 'error')
          }
        }
      })
    )

    if (acc.loggedIn) {
      actions.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-sm',
          text: '退出',
          onClick: async () => {
            const ok = await confirmAction('退出登录', `确认清除账号 ${acc.id} 的本地登录凭据？`, '确认退出')
            if (!ok) return
            try {
              await api(`/admin/api/accounts/${encodeURIComponent(acc.id)}/logout`, { method: 'POST' })
              await refreshAll(false)
              showToast(`已退出账号 ${acc.id}`, 'ok')
            } catch (err) {
              showToast(`退出失败：${err.message}`, 'error')
            }
          }
        })
      )
    }

    actions.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-danger btn-sm',
        text: '删除',
        onClick: async () => {
          const ok = await confirmAction(
            '删除账号',
            `确认永久删除账号 ${acc.id}？此操作会同时清除本机 credentials.json 中的凭据且不可恢复。`,
            '确认删除'
          )
          if (!ok) return
          try {
            await api(`/admin/api/accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' })
            if (state.activeLoginAccountId === acc.id) hideLoginBanner()
            await refreshAll(false)
            showToast(`已删除账号 ${acc.id} 并清除凭据`, 'ok')
          } catch (err) {
            showToast(`删除失败：${err.message}`, 'error')
          }
        }
      })
    )

    const row = el('div', { className: 'account-row' }, [
      el('div', { className: 'row-main' }, [
        el('div', { className: 'row-title' }, [
          el('span', { text: titleText }),
          el('span', { className: 'badge badge-muted', text: acc.platformDisplayName || acc.platform }),
          statusBadge(acc.status),
          acc.pendingLogin?.active ? el('span', { className: 'badge badge-warn', text: '登录中' }) : null
        ]),
        el('div', { className: 'row-sub' }, subItems)
      ]),
      actions
    ])

    const card = el('div', { className: 'account-card' }, [row])
    if (isExpanded && acc.loggedIn) {
      card.appendChild(buildAccountModelsDrawer(acc))
    }

    listEl.appendChild(card)
  }
}

function busyBadge(level) {
  const map = {
    idle: { text: '● 空闲', cls: 'badge-ok' },
    normal: { text: '● 空闲', cls: 'badge-ok' },
    busy: { text: '● 轻微拥堵', cls: 'badge-warn' },
    congested: { text: '● 极度拥堵', cls: 'badge-danger' },
    unavailable: { text: '● 不可用', cls: 'badge-danger' }
  }
  const info = map[level] ?? { text: '● 未知', cls: 'badge-muted' }
  return el('span', { className: `badge ${info.cls}`, text: info.text })
}

function modelLightDotClass(model) {
  const light = model?.light
  if (light === 'green') return 'avail-dot is-ok'
  if (light === 'yellow') return 'avail-dot is-warn'
  if (light === 'red') return 'avail-dot is-bad'
  return 'avail-dot'
}

function modelLightLabel(model) {
  const st = model?.availability?.state
  if (st === 'dead') return '不可用 · 已下架'
  if (st === 'denied') return '不可用 · 无权限'
  if (model?.busyLevel === 'unavailable') return '不可用 · 服务异常'
  if (st === 'noquota') return '临时限额 · 积分不足'
  if (st === 'throttled') return '临时限额 · 频率受限'
  if (st === 'busy') return '繁忙 · 排队中'
  if (model?.busyLevel === 'congested') return '繁忙 · 极度拥堵'
  if (model?.busyLevel === 'busy') return '繁忙 · 轻微拥堵'
  if (st === 'ok') return '可用'
  return '未检测'
}

function formatContextTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  return `${Math.round(n / 1000)}K`
}

async function runProbeForAccount(accountId, { silent = false } = {}) {
  if (!accountId || state.modelsProbingIds.has(accountId)) return
  state.modelsProbingIds.add(accountId)
  renderAccounts()
  if (!silent) showToast(`正在对 ${accountId} 执行零积分可用性探测...`, 'ok')
  try {
    const res = await api(`/admin/api/accounts/${encodeURIComponent(accountId)}/models/probe`, {
      method: 'POST',
      body: {}
    })
    state.modelsByAccount.set(accountId, res)
    if (!silent) {
      showToast(`${accountId} 探测完成（可用 ${res.summary?.probedAvailableCount ?? 0} / 不可用 ${res.summary?.unavailableCount ?? 0}）`, 'ok')
    }
  } catch (err) {
    if (!silent) showToast(`可用性探测失败：${err.message}`, 'error')
  } finally {
    state.modelsProbingIds.delete(accountId)
    renderAccounts()
  }
}

async function loadModelsForAccount(accountId, refresh = false) {
  if (!accountId) return
  state.modelsLoadingIds.add(accountId)
  renderAccounts()
  try {
    const query = refresh ? '?refresh=1' : ''
    const view = await api(`/admin/api/accounts/${encodeURIComponent(accountId)}/models${query}`)
    state.modelsByAccount.set(accountId, view)
  } catch (err) {
    showToast(`加载 ${accountId} 模型状态失败：${err.message}`, 'error')
  } finally {
    state.modelsLoadingIds.delete(accountId)
    renderAccounts()
  }

  const view = state.modelsByAccount.get(accountId)
  if (
    view &&
    view.loggedIn &&
    (view.summary?.total ?? 0) > 0 &&
    (view.summary?.lastSweepAt ?? 0) === 0 &&
    !state.autoProbedAccounts.has(accountId)
  ) {
    state.autoProbedAccounts.add(accountId)
    void runProbeForAccount(accountId, { silent: true })
  }
}

async function updateModelPrefs(accountId, ids, enabled) {
  if (!accountId || !Array.isArray(ids) || ids.length === 0) return
  const view = state.modelsByAccount.get(accountId)
  const allIds = (view?.models ?? []).map((m) => m.id)
  try {
    const res = await api(`/admin/api/accounts/${encodeURIComponent(accountId)}/models/prefs`, {
      method: 'PATCH',
      body: { ids, enabled, allIds }
    })
    const enabledSet = new Set(res.enabledIds ?? [])
    // Update all cached views of the same platform since prefs are per-platform
    const targetAcc = state.accounts.find((a) => a.id === accountId)
    const targetPlatform = targetAcc?.platform
    for (const [, cachedView] of state.modelsByAccount.entries()) {
      if (targetPlatform && cachedView.platform !== targetPlatform) continue
      let enabledCount = 0
      for (const m of cachedView.models ?? []) {
        m.enabled = enabledSet.has(m.id)
        if (m.enabled) enabledCount += 1
      }
      if (cachedView.summary) {
        cachedView.summary.enabledCount = enabledCount
        cachedView.summary.prefsConfigured = true
      }
    }
    renderAccounts()
  } catch (err) {
    showToast(`保存模型开关失败：${err.message}`, 'error')
    renderAccounts()
  }
}

function buildAccountModelsDrawer(acc) {
  const accountId = acc.id
  const drawer = el('div', { className: 'account-models-drawer' })
  const isLoading = state.modelsLoadingIds.has(accountId)
  const isProbing = state.modelsProbingIds.has(accountId)
  const view = state.modelsByAccount.get(accountId)

  if (isLoading && !view) {
    drawer.appendChild(el('div', { className: 'empty-state', text: '正在加载模型目录与实时繁忙度...' }))
    return drawer
  }

  if (!view) {
    drawer.appendChild(el('div', { className: 'empty-state', text: '点击刷新加载该账号模型列表' }))
    return drawer
  }

  const s = view.summary ?? {}
  const probeText = isProbing
    ? '正在零积分检测模型可用性...'
    : (s.probedAvailableCount > 0 || s.unavailableCount > 0
      ? `检测：可用 ${s.probedAvailableCount} / 繁忙限额 ${s.warnCount ?? 0} / 不可用 ${s.unavailableCount}${s.untestedCount > 0 ? ` / 未检测 ${s.untestedCount}` : ''}`
      : '尚未执行可用性检测（零积分消耗）')

  const toolbar = el('div', { className: 'models-toolbar' }, [
    el('div', { className: 'models-stats' }, [
      el('div', { text: `模型 ${s.total ?? 0} 个 · ${probeText} · 已启用 ${s.enabledCount ?? 0}` }),
      el('div', { className: 'models-legend' }, [
        el('span', { className: 'legend-item' }, [el('span', { className: 'avail-dot is-ok' }), document.createTextNode('可用')]),
        el('span', { className: 'legend-item' }, [el('span', { className: 'avail-dot is-warn' }), document.createTextNode('繁忙 / 临时限额')]),
        el('span', { className: 'legend-item' }, [el('span', { className: 'avail-dot is-bad' }), document.createTextNode('不可用')]),
        el('span', { className: 'legend-item' }, [el('span', { className: 'avail-dot' }), document.createTextNode('未检测')])
      ])
    ]),
    el('div', { className: 'models-actions' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: isLoading ? '刷新中...' : '刷新目录与繁忙度',
        disabled: isLoading || isProbing,
        onClick: () => void loadModelsForAccount(accountId, true)
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: isProbing ? '检测中...' : '检测可用性',
        disabled: isLoading || isProbing,
        onClick: () => void runProbeForAccount(accountId, { silent: false })
      })
    ])
  ])

  const searchVal = state.modelsSearchByAccount.get(accountId) ?? ''
  const searchInput = el('input', {
    type: 'search',
    className: 'search-input',
    placeholder: '搜索模型名称或 ID（例如 glm / deepseek）',
    value: searchVal,
    onInput: (ev) => {
      state.modelsSearchByAccount.set(accountId, ev.target.value)
      const cursor = ev.target.selectionStart
      renderAccounts()
      const refocused = document.querySelector(`[data-model-search="${CSS.escape(accountId)}"]`)
      if (refocused) {
        refocused.focus()
        if (typeof cursor === 'number') refocused.setSelectionRange(cursor, cursor)
      }
    }
  })
  searchInput.setAttribute('data-model-search', accountId)

  const filterBar = el('div', { className: 'models-filter-bar' }, [
    searchInput,
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      text: '全部启用',
      onClick: () => {
        const ids = (view.models ?? []).filter((m) => !m.unusable).map((m) => m.id)
        if (ids.length > 0) void updateModelPrefs(accountId, ids, true)
      }
    }),
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-sm',
      text: '全部停用',
      onClick: () => {
        const ids = (view.models ?? []).map((m) => m.id)
        if (ids.length > 0) void updateModelPrefs(accountId, ids, false)
      }
    })
  ])

  const q = searchVal.trim().toLowerCase()
  const filtered = (view.models ?? []).filter((m) => {
    if (!q) return true
    return m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q)
  })
  const usable = filtered.filter((m) => !m.unusable)
  const unusable = filtered.filter((m) => m.unusable)

  const buildModelRow = (m) => {
    const expKey = `${accountId}\0${m.id}`
    const expanded = state.expandedModelKeys.has(expKey)
    const item = el('div', { className: 'model-item' })

    const left = el('div', {
      className: 'model-left',
      onClick: () => {
        if (state.expandedModelKeys.has(expKey)) state.expandedModelKeys.delete(expKey)
        else state.expandedModelKeys.add(expKey)
        renderAccounts()
      }
    }, [
      el('span', { className: 'model-chevron', text: expanded ? '▾' : '▸' }),
      el('span', { className: modelLightDotClass(m), title: m.availability?.detail || modelLightLabel(m) }),
      el('span', { className: `model-name${m.enabled ? '' : ' is-off'}`, text: m.name || m.id })
    ])

    const toggleInput = el('input', {
      type: 'checkbox',
      checked: m.enabled === true,
      onChange: (ev) => {
        void updateModelPrefs(accountId, [m.id], ev.target.checked)
      }
    })
    const toggleLabel = el('label', { className: 'toggle-switch', title: m.enabled ? '已启用（对 /v1/models 可见）' : '已停用' }, [
      toggleInput,
      el('span', { className: 'toggle-slider' })
    ])

    const rightChildren = []
    for (const badge of m.badges ?? []) {
      rightChildren.push(el('span', { className: 'badge badge-promo', text: badge.label }))
    }
    if (m.availability?.state === 'dead') {
      rightChildren.push(el('span', { className: 'badge badge-danger', text: '已下架' }))
    } else if (m.availability?.state === 'denied') {
      rightChildren.push(el('span', { className: 'badge badge-danger', text: '无权限' }))
    } else if (m.availability?.state === 'noquota') {
      rightChildren.push(el('span', { className: 'badge badge-warn', text: '临时限额' }))
    } else if (m.availability?.state === 'throttled') {
      rightChildren.push(el('span', { className: 'badge badge-warn', text: '频率限额' }))
    } else if (m.availability?.state === 'busy') {
      rightChildren.push(el('span', { className: 'badge badge-warn', text: '排队繁忙' }))
    }
    rightChildren.push(busyBadge(m.busyLevel))
    rightChildren.push(el('span', {
      className: `model-rate${m.credits ? '' : ' is-unknown'}`,
      text: m.credits || '未知'
    }))
    rightChildren.push(toggleLabel)

    item.appendChild(el('div', { className: 'model-row' }, [left, el('div', { className: 'model-right' }, rightChildren)]))

    if (expanded) {
      const detailNodes = [
        el('span', {}, [document.createTextNode('ID: '), el('code', { text: m.id })]),
        el('span', { text: `上下文: ${formatContextTokens(m.contextWindow)}` }),
        el('span', { text: `最大输出: ${formatContextTokens(m.maxTokens)}` }),
        el('span', { text: `模态: ${(m.inputModalities ?? ['text']).join(', ')}` })
      ]
      if (m.reasoning?.efforts?.length) {
        detailNodes.push(el('span', { text: `思考档位: ${m.reasoning.efforts.map((e) => e.id).join('/')}` }))
      }
      if (m.availability?.state && m.availability.state !== 'untested') {
        const msStr = typeof m.availability.ms === 'number' ? ` (${m.availability.ms}ms)` : ''
        detailNodes.push(el('span', { text: `探测: ${m.availability.state}${m.availability.detail ? ` — ${m.availability.detail}` : ''}${msStr}` }))
      }
      if (m.description) {
        detailNodes.push(el('span', { text: m.description }))
      }
      item.appendChild(el('div', { className: 'model-detail' }, detailNodes))
    }

    return item
  }

  const buildGroup = (title, items, defaultOpen) => {
    const details = el('details', { className: 'model-group', open: defaultOpen })
    details.appendChild(
      el('summary', { className: 'model-group-summary' }, [
        el('span', { text: `${title}  ${items.length}` }),
        el('span', { className: 'muted small', text: defaultOpen ? '点击折叠' : '点击展开' })
      ])
    )
    const list = el('div', { className: 'model-group-list' })
    if (items.length === 0) {
      list.appendChild(el('div', { className: 'empty-state', text: '无匹配模型' }))
    } else {
      for (const m of items) list.appendChild(buildModelRow(m))
    }
    details.appendChild(list)
    return details
  }

  const groupsWrap = el('div', { className: 'models-groups' }, [
    buildGroup('可用模型', usable, true),
    buildGroup('不可用模型', unusable, false)
  ])

  drawer.append(toolbar, filterBar, groupsWrap)
  return drawer
}

function renderKeys() {
  const listEl = document.getElementById('keys-list')
  const countEl = document.getElementById('keys-count-label')
  clear(listEl)
  countEl.textContent = `共 ${state.keys.length} 个密钥`

  if (state.keys.length === 0) {
    listEl.appendChild(el('div', { className: 'empty-state', text: '尚未创建 API Key，请在上方创建后接入 OpenAI 客户端。' }))
    return
  }

  for (const key of state.keys) {
    const row = el('div', { className: 'key-row' }, [
      el('div', { className: 'row-main' }, [
        el('div', { className: 'row-title' }, [
          el('span', { text: key.name }),
          el('span', { className: key.enabled ? 'badge badge-ok' : 'badge badge-muted', text: key.enabled ? '启用' : '已禁用' }),
          key.rateLimitRpm ? el('span', { className: 'badge badge-muted', text: `${key.rateLimitRpm} RPM` }) : null
        ]),
        el('div', { className: 'row-sub' }, [
          el('span', { text: `前缀: ${key.prefix}...` }),
          el('span', { text: `ID: ${key.id}` }),
          el('span', { text: `创建: ${formatTime(key.createdAt)}` })
        ])
      ]),
      el('div', { className: 'row-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: key.enabled ? '禁用' : '启用',
          onClick: async () => {
            try {
              await api(`/admin/api/keys/${encodeURIComponent(key.id)}`, {
                method: 'PATCH',
                body: { enabled: !key.enabled }
              })
              await loadKeys()
              showToast(`已${key.enabled ? '禁用' : '启用'}密钥 ${key.name}`, 'ok')
            } catch (err) {
              showToast(`操作失败：${err.message}`, 'error')
            }
          }
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-sm',
          text: '撤销',
          onClick: async () => {
            const ok = await confirmAction('撤销 API Key', `确认永久撤销密钥 "${key.name}"？正在使用此密钥的客户端将立即收到 401。`, '确认撤销')
            if (!ok) return
            try {
              await api(`/admin/api/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' })
              await loadKeys()
              showToast(`已撤销密钥 ${key.name}`, 'ok')
            } catch (err) {
              showToast(`撤销失败：${err.message}`, 'error')
            }
          }
        })
      ])
    ])
    listEl.appendChild(row)
  }
}

function renderSettings() {
  if (!state.settings) return
  document.getElementById('gateway-url').textContent = state.gatewayUrl
  document.getElementById('setting-bind-host').value = state.settings.server?.bindHost || '127.0.0.1'
  document.getElementById('setting-port').value = String(state.settings.server?.port ?? 3399)
  document.getElementById('setting-auto-switch').checked = state.settings.failover?.autoSwitch !== false
  document.getElementById('setting-balance-sec').value = String(Math.round((state.settings.refresh?.balanceIntervalMs ?? 60000) / 1000))
  document.getElementById('setting-keepalive-min').value = String(Math.round((state.settings.refresh?.tokenKeepaliveIntervalMs ?? 600000) / 60000))
}

function renderPlatformSelect() {
  const select = document.getElementById('add-platform')
  const prev = select.value
  clear(select)
  for (const p of state.platforms) {
    select.appendChild(el('option', { value: p.id, text: `${p.displayName} (${p.id})` }))
  }
  if (prev && state.platforms.some((p) => p.id === prev)) {
    select.value = prev
  }
}

async function loadAccountsOnly() {
  const data = await api('/admin/api/accounts')
  state.accounts = data.accounts ?? []
}

async function loadKeys() {
  const data = await api('/admin/api/keys')
  state.keys = data.keys ?? []
  renderKeys()
}

async function loadSettings() {
  const data = await api('/admin/api/settings')
  state.settings = data.settings
  if (data.gatewayUrl) state.gatewayUrl = data.gatewayUrl
  renderSettings()
}

async function refreshAll(forcePool = false) {
  const [platRes, poolRes, accRes, keyRes, setRes] = await Promise.all([
    api('/admin/api/platforms'),
    api(forcePool ? '/admin/api/pool?refresh=1' : '/admin/api/pool'),
    api('/admin/api/accounts'),
    api('/admin/api/keys'),
    api('/admin/api/settings')
  ])
  state.platforms = platRes.platforms ?? []
  state.pool = poolRes.pool ?? null
  state.accounts = accRes.accounts ?? []
  state.keys = keyRes.keys ?? []
  state.settings = setRes.settings ?? null
  if (setRes.gatewayUrl) state.gatewayUrl = setRes.gatewayUrl

  renderPlatformSelect()
  renderPool()
  renderAccounts()
  renderKeys()
  renderSettings()
}

function switchTab(tabName) {
  state.activeTab = tabName
  for (const btn of document.querySelectorAll('.tab-btn')) {
    const active = btn.dataset.tab === tabName
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    const active = panel.id === `panel-${tabName}`
    panel.classList.toggle('is-active', active)
    panel.hidden = !active
  }
}

function wireEvents() {
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  }

  document.getElementById('btn-copy-gateway').addEventListener('click', () => {
    void copyText(state.gatewayUrl, '已复制网关 Base URL')
  })

  document.getElementById('btn-refresh-pool').addEventListener('click', async () => {
    try {
      const res = await api('/admin/api/pool/refresh', { method: 'POST' })
      state.pool = res.pool
      await loadAccountsOnly()
      renderPool()
      renderAccounts()
      showToast('额度池已刷新', 'ok')
    } catch (err) {
      showToast(`刷新失败：${err.message}`, 'error')
    }
  })

  document.getElementById('btn-checkin-all').addEventListener('click', async () => {
    try {
      const res = await api('/admin/api/checkin', { method: 'POST' })
      state.pool = res.pool
      await loadAccountsOnly()
      renderPool()
      renderAccounts()
      const count = Array.isArray(res.results) ? res.results.length : 0
      showToast(`批量签到完成（处理 ${count} 个支持签到的账号）`, 'ok')
    } catch (err) {
      showToast(`批量签到失败：${err.message}`, 'error')
    }
  })

  document.getElementById('btn-clear-state').addEventListener('click', async () => {
    try {
      const res = await api('/admin/api/pool/clear-state', { method: 'POST', body: { accountId: 'all' } })
      state.pool = res.pool
      await loadAccountsOnly()
      renderPool()
      renderAccounts()
      showToast('已清除所有账号的冷却与耗尽标记', 'ok')
    } catch (err) {
      showToast(`清除失败：${err.message}`, 'error')
    }
  })

  document.getElementById('form-add-account').addEventListener('submit', async (event) => {
    event.preventDefault()
    const platform = document.getElementById('add-platform').value
    const label = document.getElementById('add-label').value.trim()
    const startLogin = document.getElementById('add-start-login').checked
    try {
      const res = await api('/admin/api/accounts', {
        method: 'POST',
        body: { platform, label, startLogin, openBrowser: false }
      })
      document.getElementById('add-label').value = ''
      await refreshAll(false)
      if (res.login?.url) {
        showLoginBanner(res.account.id, res.login.url)
        showToast(`已添加账号 ${res.account.id}，请打开上方链接完成登录`, 'ok')
      } else if (res.login?.error) {
        showToast(`账号 ${res.account.id} 已添加，但获取登录链接失败：${res.login.error}`, 'error')
      } else {
        showToast(`已添加账号 ${res.account.id}`, 'ok')
      }
    } catch (err) {
      showToast(`添加账号失败：${err.message}`, 'error')
    }
  })

  document.getElementById('btn-copy-login-url').addEventListener('click', () => {
    const url = document.getElementById('login-banner-url').textContent
    if (url) void copyText(url, '已复制登录链接')
  })

  document.getElementById('btn-dismiss-login').addEventListener('click', () => {
    hideLoginBanner()
  })

  let lastPlaintextKey = ''
  let lastSnippet = ''
  document.getElementById('form-create-key').addEventListener('submit', async (event) => {
    event.preventDefault()
    const name = document.getElementById('key-name').value.trim()
    const rpmRaw = document.getElementById('key-rpm').value.trim()
    const body = { name }
    if (rpmRaw.length > 0) body.rateLimitRpm = Number(rpmRaw)
    try {
      const res = await api('/admin/api/keys', { method: 'POST', body })
      document.getElementById('key-name').value = ''
      document.getElementById('key-rpm').value = ''
      lastPlaintextKey = res.plaintextKey
      lastSnippet = `curl ${state.gatewayUrl}/chat/completions \\\n  -H "Authorization: Bearer ${lastPlaintextKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"glm-5.3","messages":[{"role":"user","content":"你好"}]}'`
      document.getElementById('new-key-plaintext').textContent = lastPlaintextKey
      document.getElementById('new-key-snippet').textContent = lastSnippet
      document.getElementById('new-key-banner').hidden = false
      await loadKeys()
      showToast(`已创建密钥 "${res.key.name}"，请立即保存明文`, 'ok')
    } catch (err) {
      showToast(`创建失败：${err.message}`, 'error')
    }
  })

  document.getElementById('btn-copy-new-key').addEventListener('click', () => {
    if (lastPlaintextKey) void copyText(lastPlaintextKey, '已复制 API Key 明文')
  })

  document.getElementById('btn-copy-snippet').addEventListener('click', () => {
    if (lastSnippet) void copyText(lastSnippet, '已复制 curl 调用示例')
  })

  document.getElementById('btn-dismiss-new-key').addEventListener('click', () => {
    lastPlaintextKey = ''
    lastSnippet = ''
    document.getElementById('new-key-plaintext').textContent = ''
    document.getElementById('new-key-snippet').textContent = ''
    document.getElementById('new-key-banner').hidden = true
  })

  document.getElementById('form-settings').addEventListener('submit', async (event) => {
    event.preventDefault()
    const bindHost = document.getElementById('setting-bind-host').value
    const port = Number(document.getElementById('setting-port').value)
    const balanceSec = Number(document.getElementById('setting-balance-sec').value)
    const keepaliveMin = Number(document.getElementById('setting-keepalive-min').value)
    const autoSwitch = document.getElementById('setting-auto-switch').checked

    try {
      const res = await api('/admin/api/settings', {
        method: 'PATCH',
        body: {
          server: { bindHost, port },
          failover: { autoSwitch },
          refresh: {
            balanceIntervalMs: Math.round(balanceSec * 1000),
            tokenKeepaliveIntervalMs: Math.round(keepaliveMin * 60000)
          }
        }
      })
      state.settings = res.settings
      renderSettings()
      const hint = document.getElementById('settings-hint')
      hint.textContent = res.restartRequired ? '监听地址/端口已保存，请重启服务生效。' : '设置已保存并立即生效。'
      showToast(hint.textContent, 'ok')
    } catch (err) {
      showToast(`保存设置失败：${err.message}`, 'error')
    }
  })
}

async function boot() {
  wireEvents()
  try {
    await refreshAll(false)
  } catch (err) {
    showToast(`初始化加载失败：${err.message}`, 'error')
  }
  state.autoRefreshTimer = setInterval(() => {
    if (document.hidden) return
    void api('/admin/api/pool')
      .then((res) => {
        state.pool = res.pool
        renderPool()
      })
      .catch(() => {})
  }, 15000)
}

void boot()
