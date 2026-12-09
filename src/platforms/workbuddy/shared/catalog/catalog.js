/**
 * The WorkBuddy model catalog, read live from the deployment.
 *
 * `/console/enterprises/personal/models` is the account-scoped catalog and the
 * preferred source; `/v3/config` publishes the same model metadata
 * deployment-wide and is the fallback. Neither is a local guess: when both
 * fail the catalog is empty and callers can surface that state, because a model
 * list the account cannot actually call is worse than none.
 *
 * Known availability: China serves the scoped endpoint and rejects plugin
 * tokens on `/v3/config` (`12403`); international serves `/v3/config` while its
 * scoped endpoint answers 500 from the gateway.
 */

import { readString, requestJson, responseData, responseMessage } from '#core/http/client'

/**
 * @typedef {object} CatalogEntry
 * @property {string} id
 * @property {string} name
 * @property {number} [contextWindow]
 * @property {number} [maxTokens]
 * @property {string[]} input              `['text']` or `['text','image']`
 * @property {Record<string,string>} [efforts]  level -> wire spelling
 * @property {string} [defaultEffort]
 * @property {boolean} [thinking]          send `thinking: {type:'enabled'}`
 * @property {boolean} [preset]            router preset rather than a model
 */

/** Bare router aliases carry no metadata and are not selectable by id. */
export const ALIAS_MODEL_IDS = new Set(['auto', 'default'])

/**
 * Router presets rather than concrete models: the picker lists them apart
 * because "Auto / Fast / Balanced / Primary / Deep" choose a backend at
 * request time and bill at a variable rate. Neither payload marks them, so the
 * known alias ids plus `isDefault` are the whole signal.
 */
export const PRESET_MODEL_IDS = new Set([
  'auto',
  'default',
  'default-model',
  'fast-model',
  'balanced-model',
  'primary-model',
  'deep-model'
])

/**
 * Reasoning levels in increasing depth. The server never sends them sorted, and
 * callers render pickers in array order, so every level list this module
 * produces is sorted by this table.
 */
export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const byEffortOrder = (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)

/**
 * Whether an id belongs in the model picker.
 *
 * Bare router aliases are excluded on purpose so they stay callable if
 * explicitly pinned, while not advertised as concrete selectable models.
 */
export function isCatalogModelId(id) {
  return typeof id === 'string' && id.length > 0 && !ALIAS_MODEL_IDS.has(id)
}

/**
 * Whether an id may be *advertised* at all: not a bare alias, not a router
 * preset. Used wherever a list arrives from outside the catalog parsers (the
 * imported account list), so an import cannot reintroduce what the policy
 * deliberately keeps out.
 */
export function isAdvertisableId(id) {
  return isCatalogModelId(id) && !PRESET_MODEL_IDS.has(id)
}

/**
 * The admission policy for the picker, applied to the merged catalog and again
 * when reading the cache.
 *
 * 1. Bare aliases stop here ({@link isCatalogModelId}).
 * 2. Router presets are excluded on both deployments.
 * 3. A model the account-scoped payload whitelists (`official: true`) is kept.
 * 4. Everything else needs a live `credits` rate.
 */
export function keepModel(entry) {
  if (!isCatalogModelId(entry?.id)) return false
  if (entry.preset === true) return false
  if (entry.official === true) return true
  return typeof entry.credits === 'string' && entry.credits.length > 0
}

const isPresetModel = (id, meta) => PRESET_MODEL_IDS.has(id) || meta?.isDefault === true

/** Non-chat artifacts both payloads also list (completions, image models, tiny classifiers). */
const NON_CHAT_TAG = /(?:^|-)to-(?:image|video|audio|speech)$/i

/** Whether a catalog id can serve a chat completion. */
export function isChatModel(id, meta) {
  if (id.startsWith('nes-') || id.startsWith('completion-') || id.startsWith('codewise-')) return false
  if (meta?.disabled === true) return false
  if (meta?.supportsExtra === true) return false
  if (meta?.videoGeneration !== undefined) return false
  const tags = meta?.tags
  if (Array.isArray(tags) && tags.some((tag) => typeof tag === 'string' && NON_CHAT_TAG.test(tag))) return false
  const maxOutput = meta?.maxOutputTokens
  if (typeof maxOutput === 'number' && maxOutput > 0 && maxOutput <= 256) return false
  return true
}

/**
 * One model record -> a catalog entry.
 *
 * Fields the payload does not carry are omitted, never set to `undefined`, so
 * merging multiple sources never overwrites supplied values.
 */
function parseTagBadges(tags) {
  if (!Array.isArray(tags)) return []
  const out = []
  const seen = new Set()
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.startsWith('badge:')) continue
    const parts = tag.slice('badge:'.length).split(':')
    const label = (parts[0] ?? '').trim()
    const color = (parts[1] ?? '').trim()
    if (label.length === 0 || seen.has(label)) continue
    seen.add(label)
    out.push({ label, ...(color.length > 0 ? { color } : {}) })
  }
  return out
}

export function entryFromMeta(id, meta) {
  const reasoning = typeof meta?.reasoning === 'object' && meta.reasoning !== null ? meta.reasoning : undefined
  const levels = effortLevels(reasoning)
  const declared = declaredEffort(reasoning)
  const descriptionZh = readString(meta, 'descriptionZh')
  const descriptionEn = readString(meta, 'descriptionEn')
  const credits = readString(meta, 'credits')
  const badges = parseTagBadges(meta?.tags)
  const entry = {
    id,
    name: readString(meta, 'name'),
    ...(descriptionZh.length === 0 ? {} : { descriptionZh }),
    ...(descriptionEn.length === 0 ? {} : { descriptionEn }),
    ...(credits.length === 0 ? {} : { credits }),
    ...(badges.length === 0 ? {} : { badges }),
    ...(typeof meta?.maxInputTokens === 'number' ? { contextWindow: meta.maxInputTokens } : {}),
    ...(typeof meta?.maxOutputTokens === 'number' ? { maxTokens: meta.maxOutputTokens } : {}),
    input: meta?.supportsImages === true ? ['text', 'image'] : ['text'],
    ...(levels.length === 0 ? {} : { efforts: Object.fromEntries(levels.map((level) => [level, level])) }),
    ...(declared === undefined ? {} : { defaultEffort: declared }),
    ...(id.startsWith('deepseek-') ? { thinking: true } : {}),
    ...(typeof meta?.requiredUserType === 'string' && meta.requiredUserType.length > 0 ? { requiredUserType: meta.requiredUserType } : {}),
    preset: isPresetModel(id, meta)
  }
  return withConsistentEfforts(entry)
}

/** The ids an `agents[]` entry whitelists, most authoritative first. */
function whitelistedIds(agents) {
  if (!Array.isArray(agents)) return []
  for (const agentName of ['cli', 'craft']) {
    const agent = agents.find((entry) => typeof entry === 'object' && entry !== null && entry.name === agentName)
    if (agent === undefined || !Array.isArray(agent.models)) continue
    const ids = agent.models.filter((id) => typeof id === 'string' && id.length > 0)
    if (ids.length > 0) return ids
  }
  return []
}

/** `supportedEfforts` as a canonical-ordered list; `[]` when the server is silent. */
function effortLevels(reasoning) {
  if (!Array.isArray(reasoning?.supportedEfforts)) return []
  const levels = reasoning.supportedEfforts.filter((level) => typeof level === 'string' && level.length > 0)
  return [...new Set(levels)].sort(byEffortOrder)
}

/** The level to preselect: `defaultEffort` on config data, `effort` on scoped data. */
function declaredEffort(reasoning) {
  for (const key of ['defaultEffort', 'effort']) {
    const value = reasoning?.[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Keep `defaultEffort` inside `efforts`.
 *
 * Order of preference: the entry's own value when it is in the list, then any
 * candidate the caller offers (typically the other source's declared default),
 * then the first supported level.
 *
 * @param {object} entry
 * @param {(string | undefined)[]} candidates other sources' declared defaults
 */
export function withConsistentEfforts(entry, candidates = []) {
  const levels = entry.efforts === undefined ? [] : Object.keys(entry.efforts)
  if (levels.length === 0) {
    const only = entry.defaultEffort
    return only === undefined ? entry : { ...entry, efforts: { [only]: only } }
  }
  if (entry.defaultEffort !== undefined && levels.includes(entry.defaultEffort)) return entry
  const picked = candidates.find((level) => typeof level === 'string' && levels.includes(level)) ?? levels[0]
  return entry.defaultEffort === picked ? entry : { ...entry, defaultEffort: picked }
}

/** The first argument that is a non-empty string, or undefined. */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

/** Fill each entry with what the other source knows. */
export function mergeEntries(entries, extra) {
  if (extra.length === 0) return entries
  const byId = new Map(extra.map((entry) => [entry.id, entry]))
  return entries.map((entry) => {
    const other = byId.get(entry.id)
    if (other === undefined) return entry
    const levels = [...new Set([...(entry.efforts === undefined ? [] : Object.keys(entry.efforts)), ...(other.efforts === undefined ? [] : Object.keys(other.efforts))])]
      .sort(byEffortOrder)
    const merged = {
      ...entry,
      name: firstNonEmpty(entry.name, other.name, entry.id),
      ...(entry.descriptionZh === undefined && other.descriptionZh !== undefined ? { descriptionZh: other.descriptionZh } : {}),
      ...(entry.descriptionEn === undefined && other.descriptionEn !== undefined ? { descriptionEn: other.descriptionEn } : {}),
      ...(entry.credits === undefined && other.credits !== undefined ? { credits: other.credits } : {}),
      ...(entry.contextWindow === undefined && other.contextWindow !== undefined ? { contextWindow: other.contextWindow } : {}),
      ...(entry.maxTokens === undefined && other.maxTokens !== undefined ? { maxTokens: other.maxTokens } : {}),
      ...(entry.defaultEffort === undefined && other.defaultEffort !== undefined ? { defaultEffort: other.defaultEffort } : {}),
      ...(entry.promotion === undefined && other.promotion !== undefined ? { promotion: other.promotion } : {}),
      ...(entry.badges === undefined && other.badges !== undefined ? { badges: other.badges } : {}),
      ...(levels.length === 0 ? {} : { efforts: Object.fromEntries(levels.map((level) => [level, level])) }),
      ...(entry.official === true || other.official === true ? { official: true } : {}),
      input: entry.input.includes('image') || other.input.includes('image') ? ['text', 'image'] : ['text']
    }
    return withConsistentEfforts(merged, [other.defaultEffort])
  })
}

function catalogHeaders(region, token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'X-Domain': region?.apiDomain ?? '',
    'X-Product': 'SaaS',
    'X-Product-Code': 'workbuddy',
    ...(typeof region?.userAgent === 'string' && region.userAgent.length > 0 ? { 'User-Agent': region.userAgent } : {})
  }
}

/** The account-scoped catalog: full metadata, and the preferred source. */
async function fetchScopedModelEntries(region, token) {
  const { status, json } = await requestJson('GET', `${region.endpoint}/console/enterprises/personal/models`, catalogHeaders(region, token))
  if (status !== 200) throw new Error(`models HTTP ${status}${responseMessage(json) ? `: ${responseMessage(json)}` : ''}`)
  const data = responseData(json)
  const models = data?.models
  if (!Array.isArray(models)) return []
  const official = new Set(whitelistedIds(data?.agents))
  return models
    .filter((model) => typeof model === 'object' && model !== null)
    .map((model) => {
      const id = readString(model, 'id')
      return { id, meta: model }
    })
    .filter(({ id, meta }) => isCatalogModelId(id) && isChatModel(id, meta))
    .map(({ id, meta }) => {
      const entry = entryFromMeta(id, meta)
      const promotion = promotionFor(id, data?.modelPromotions)
      return {
        ...entry,
        ...(promotion === undefined ? {} : { promotion }),
        official: official.has(entry.id)
      }
    })
}

/** The promotion attached to a model, if the deployment announces one. */
export function promotionFor(modelId, promotions) {
  if (!Array.isArray(promotions)) return undefined
  const active = promotions
    .filter((promotion) => promotion?.enabled !== false)
    .filter((promotion) => Array.isArray(promotion.modelIds) && promotion.modelIds.includes(modelId))
    .sort((a, b) => (typeof b?.priority === 'number' ? b.priority : 0) - (typeof a?.priority === 'number' ? a.priority : 0))[0]
  if (active === undefined) return undefined
  const label = readString(active.badge, 'label')
  const color = readString(active.badge, 'color')
  const text = readString(active.hover, 'textZh')
  const discounted = readString(active.discount, 'discountedCredits')
  const kind = readString(active, 'kind')
  const from = readString(active.schedule, 'validFrom')
  const until = readString(active.schedule, 'validUntil')
  if (label.length === 0 && text.length === 0 && discounted.length === 0) return undefined
  return {
    ...(label.length === 0 ? {} : { label }),
    ...(color.length === 0 ? {} : { color }),
    ...(text.length === 0 ? {} : { text }),
    ...(discounted.length === 0 ? {} : { discounted }),
    ...(kind.length === 0 ? {} : { kind }),
    ...(from.length === 0 ? {} : { from }),
    ...(until.length === 0 ? {} : { until })
  }
}

export function parseModelsFromConfig(json) {
  const data = responseData(json)
  if (data === undefined) return []
  const metaById = new Map()
  if (Array.isArray(data.models)) {
    for (const model of data.models) {
      if (typeof model !== 'object' || model === null) continue
      const id = readString(model, 'id')
      if (id.length > 0) metaById.set(id, model)
    }
  }
  const preferred = whitelistedIds(data.agents)
  const ids = []
  const seen = new Set()
  const push = (id) => {
    if (!isCatalogModelId(id) || seen.has(id)) return
    if (!isChatModel(id, metaById.get(id))) return
    seen.add(id)
    ids.push(id)
  }
  for (const id of preferred) push(id)
  for (const id of metaById.keys()) push(id)

  return ids.map((id) => {
    const entry = entryFromMeta(id, metaById.get(id))
    const promotion = promotionFor(id, data.modelPromotions)
    return promotion === undefined ? entry : { ...entry, promotion }
  })
}

async function fetchConfigModelEntries(region, token) {
  const { status, json } = await requestJson('GET', `${region.endpoint}/v3/config`, catalogHeaders(region, token))
  if (status !== 200) throw new Error(`v3/config HTTP ${status}${responseMessage(json) ? `: ${responseMessage(json)}` : ''}`)
  return parseModelsFromConfig(json)
}

/**
 * The account's live model catalog.
 *
 * Resolves `token` once before querying `/console/enterprises/personal/models`
 * and `/v3/config` in parallel, merges via {@link mergeEntries}, and filters
 * via {@link keepModel}.
 *
 * @param {object} region
 * @param {{ freshToken?: (region: object) => Promise<string>, token?: string, logger?: object }} [deps]
 * @returns {Promise<{ entries: CatalogEntry[], source: 'scoped'|'config'|'none', reasons: string[] }>}
 */
export async function fetchModelEntries(region, deps = {}) {
  let token = ''
  let tokenError = ''
  try {
    const resolved = deps.token ?? (typeof deps.freshToken === 'function' ? await deps.freshToken(region) : '')
    token = typeof resolved === 'string' ? resolved : ''
  } catch (error) {
    tokenError = error instanceof Error ? error.message : String(error)
  }

  if (token.length === 0) {
    const base = `未登录（${region?.id ?? 'unknown'}）`
    const reason = tokenError.length > 0 ? `${base}: ${tokenError}` : base
    deps.logger?.warn?.(reason)
    return { entries: [], source: 'none', reasons: [`scoped: ${reason}`, `config: ${reason}`] }
  }

  const reasons = []
  const attempt = async (name, fetchEntries) => {
    try {
      const entries = await fetchEntries(region, token)
      if (entries.length === 0) reasons.push(`${name}: 空目录`)
      return entries
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      reasons.push(`${name}: ${message}`)
      deps.logger?.warn?.(`catalog ${name} failed: ${message}`)
      return []
    }
  }

  const [scoped, config] = await Promise.all([
    attempt('scoped', fetchScopedModelEntries),
    attempt('config', fetchConfigModelEntries)
  ])
  const merge = (entries) => entries.filter(keepModel)
  if (scoped.length > 0) return { entries: merge(mergeEntries(scoped, config)), source: 'scoped', reasons }
  if (config.length > 0) return { entries: merge(config), source: 'config', reasons }
  return { entries: [], source: 'none', reasons }
}
