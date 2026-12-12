/**
 * dsh-prompt-injector · 宿主半区
 *
 * 作用：① 披露每一轮对话开始前会被自动注入的全部提示词（只读清单）
 *       ② 允许**逐段开关**：关掉的段真的不会进请求（走官方 `system-prompt/assemble` 瀑布）
 *
 * 拦截机制（本插件的关键，不是"展示层隐藏"）：
 *   DSH 每次组装提示词时都会走 `system-prompt/assemble` 瀑布事件，
 *   参数 `assembly` 是**可变对象**，其返回值即权威结果（见官方类型注释与 loop.spec.ts 的用法）。
 *   我们在瀑布里按名字删除被禁用的 sections / contexts / tools / variables，
 *   于是模型**真的收不到**这些内容 —— 省下的是真实 token，不是视觉隐藏。
 *
 * 设计约束：
 *   - 默认**全部启用**（不加开关即原样透传，绝不悄悄改变你的环境）；
 *   - 只按名字过滤，不改写任何段的内容；
 *   - 开关持久化到 <DSH_HOME>/prompt-injector/config.json（原子写，改动下一轮即生效）；
 *   - 不向会话注入任何提示词/工具（R61 前缀稳定）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'prompt-injector'
/** systemPrompt（组装结果 + 瀑布拦截）与 webServer（API）都是硬依赖。 */
export const inject = ['systemPrompt', 'webServer']

const PREFIX = '/prompt-injector'
const KINDS = ['sections', 'contexts', 'tools', 'variables']

function stateDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'prompt-injector')
}
function configPath() { return join(stateDir(), 'config.json') }

/** 被禁用的名字：按类别分开存，避免同名碰撞。 */
function loadConfig() {
  const empty = { sections: [], contexts: [], tools: [], variables: [] }
  const p = configPath()
  if (!existsSync(p)) return empty
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return {
      sections: Array.isArray(raw.sections) ? raw.sections : [],
      contexts: Array.isArray(raw.contexts) ? raw.contexts : [],
      tools: Array.isArray(raw.tools) ? raw.tools : [],
      variables: Array.isArray(raw.variables) ? raw.variables : [],
    }
  } catch { return empty }
}

/** 原子写：先写临时文件再 rename，避免半截文件（settings-file 的教训）。 */
function saveConfig(cfg) {
  const p = configPath()
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
  renameSync(tmp, p)
}

function json(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = ''
    req.on('data', (c) => { d += c; if (d.length > 1_000_000) req.destroy() })
    req.on('end', () => resolve(d))
    req.on('error', () => resolve(''))
  })
}

/** 按名字前缀推断来源，让用户知道「这段是谁塞进来的」。 */
function originOf(name) {
  if (!name) return '未知'
  if (name.startsWith('harness:')) return 'DSH 内核（harness）'
  if (name.startsWith('app:')) return 'DSH 应用层（app）'
  if (name.startsWith('deployment:')) return '部署人设（deployment）'
  if (name.startsWith('safety:')) return '安全策略插件'
  if (name.startsWith('sandbox:')) return '沙箱策略插件'
  if (name.startsWith('approval:')) return '审批策略插件'
  if (name.startsWith('plan:')) return '计划策略插件'
  if (name.startsWith('tool:')) return '工具说明（tool）'
  if (name.startsWith('ui:')) return '界面层（ui）'
  if (name.startsWith('context:')) return '上下文（context）'
  if (name.includes('memgas') || name.startsWith('memory')) return 'memgas 记忆系统'
  if (name.includes('injector')) return 'plugin-injector'
  return '其它/第三方插件'
}

function scopeOf(ctx, sessionId) {
  try {
    const agents = ctx.get('agents')
    if (agents && sessionId) { const a = agents.get(sessionId); if (a) return a }
    const sessions = ctx.get('sessions')
    if (sessions && sessionId) { const s = sessions.get(sessionId); if (s) return s }
  } catch { /* 拿不到就退化为全局 scope */ }
  return undefined
}


/**
 * 「旁路」计数器：>0 时本插件的瀑布监听器**不过滤**，用于 dump 时取完整视图。
 *
 * 为什么需要：`system-prompt/assemble` 是瀑布，监听器会**就地删掉**被禁的段，
 * 于是 assemble() 的返回值里没有被禁的段 —— 界面若以此为准，"禁了就消失、用户无法恢复"。
 * 用计数（不是布尔）以免并发 dump 互相把旁路关掉。
 */
let bypassDepth = 0

/** 取「未过滤」的完整注入视图（只读，不改任何持久化状态）。 */
async function assembleUnfiltered(ctx, sessionId) {
  bypassDepth += 1
  try {
    return await ctx.systemPrompt.assemble({ scope: scopeOf(ctx, sessionId) })
  } catch { return null } finally { bypassDepth -= 1 }
}


/** 注入类消息的种类 → 人类可读的说明（用户要的是"这段是干什么的"）。 */
const KIND_INFO = {
  'skill-catalog': { title: '技能目录（skill-catalog）', what: '告诉模型本会话有哪些「技能」可用（技能=可复用的任务指令包），并指示它在任务匹配时先调用 skill 工具加载。', why: '模型不知道有哪些技能就不会用；但它只给摘要，正文要加载后才进上下文。' },
  'agent-instructions': { title: '工作区规则（AGENTS.md 等）', what: '把工作区/主目录里的 AGENTS.md、CLAUDE.md 等指令文件的内容整段注入。', why: '让模型遵守你写的项目规则；内容多长就注入多长，是常见的"每轮固定开销"。' },
  'plugin': { title: '插件注入（运行时上下文 / 记忆 / 回调等）', what: '插件通过会话消息注入的内容：运行时上下文快照（如 plugin-injector 的环境说明）、长期记忆召回（memgas）、后台任务通知、压缩检查点等。', why: '这类注入以**普通用户消息**形式进入会话，历史里会一直保留。' },
  'goal': { title: '目标状态通知（goal）', what: '会话目标的状态变化（创建/完成/被阻塞）通知。', why: '让模型知道长期目标进展。' },
  'agent-message': { title: '子代理消息', what: '子代理回传给父会话的消息。', why: '父会话需要看到子代理的产出。' },
  'subagent-settled': { title: '子代理结束通知', what: '某个子代理运行结束的通知。', why: '让父会话知道可以收敛。' },
  'user-approval': { title: '审批/权限变更通知', what: '审批策略或权限模式发生变化时的通知。', why: '让模型知道现在的授权边界。' },
  'compaction': { title: '上下文压缩检查点', what: '自动压缩生成的检查点摘要，用于替代被压缩掉的历史。', why: '压缩后模型靠它理解前文。' },
}

function describeKind(kind, src) {
  const info = KIND_INFO[kind]
  const who = src && src.plugin ? String(src.plugin) : ''
  const form = src && src.form ? String(src.form) : ''
  const base = info ? `${info.title}` : `其它注入（${kind}）`
  const title = who ? `${base} · ${who}${form ? ` · ${form}` : ''}` : base
  const what = info ? info.what : '会话中被注入的一段内容（来源未在已知种类表中，请展开看正文判断）。'
  const why = info ? info.why : ''
  const sections = Array.isArray(src && src.sections)
    ? src.sections.map((x) => ({ name: x && x.name, chars: ((x && x.text) || '').length }))
    : null
  return { title, what, why, sections }
}

/**
 * 读某个会话的注入类消息。
 *
 * 为什么要单独做：这些内容**不经过** `systemPrompt.assemble()`，
 * 而是以 UserMessage 形式写进会话（source.kind 标明来源）。
 * 只读 systemPrompt 会整类漏掉它们 —— 这正是用户反馈"skill 在列表里根本没有"的原因。
 */
async function readSessionInjections(ctx, sessionId, limit) {
  const sessions = ctx.get('sessions')
  if (!sessions) throw new Error('sessions 服务不可用')
  let session = sessionId ? sessions.get(sessionId) : undefined
  if (!session) {
    // 未指定就取最近一个会话
    const list = typeof sessions.list === 'function' ? sessions.list() : []
    session = list[list.length - 1]
  }
  if (!session) throw new Error('找不到会话（请带 sessionId 参数）')
  const sid = session.id ?? sessionId ?? null
  const events = typeof session.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : (typeof session.events === 'function' ? session.events() : [])
  // 只保留「仍在当前表面（surface）里」的注入：被压缩/替换掉的不再占用上下文
  const surface = new Set(session.surface && session.surface.nodes ? session.surface.nodes : [])
  const seen = new Map()
  for (const ev of events) {
    if (!ev || ev.type !== 'user/message') continue
    const d = ev.data || {}
    const src = d.source || {}
    const kind = String(src.kind || '')
    if (!kind || kind === 'user') continue      // 用户自己的消息不算注入
    const inSurface = surface.size === 0 ? true : surface.has(ev.seq)
    const blocks = Array.isArray(d.content) ? d.content : []
    const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n')
    if (!text) continue
    const info = describeKind(kind, src)
    const key = `${kind}|${src.plugin || ''}|${src.form || ''}|${text.length}`
    const item = {
      kind, inSurface, seq: ev.seq,
      name: info.title, what: info.what, why: info.why,
      origin: src.plugin ? String(src.plugin) : (kind === 'agent-instructions' ? 'AGENTS.md 机制' : kind),
      chars: text.length,
      sections: info.sections,
      text: text.length > 200000 ? text.slice(0, 200000) + '\n…（已截断）' : text,
      at: ev.time ? new Date(ev.time).toISOString() : null,
    }
    const cur = seen.get(key)
    // 同形态保留最后一条（最新覆盖旧的）
    if (!cur || (ev.seq ?? 0) >= (cur.seq ?? 0)) seen.set(key, item)
  }
  const items = [...seen.values()].sort((a, b) => (b.chars || 0) - (a.chars || 0))
  const groups = {}
  for (const it of items) {
    const g = groups[it.kind] || (groups[it.kind] = {
      kind: it.kind,
      title: (KIND_INFO[it.kind] && KIND_INFO[it.kind].title) || `其它注入（${it.kind}）`,
      what: (KIND_INFO[it.kind] && KIND_INFO[it.kind].what) || '',
      why: (KIND_INFO[it.kind] && KIND_INFO[it.kind].why) || '',
      items: [], chars: 0,
    })
    g.items.push(it); g.chars += it.chars || 0
  }
  return {
    sessionId: sid,
    total: { kinds: Object.keys(groups).length, items: items.length, chars: items.reduce((n, x) => n + x.chars, 0) },
    groups: Object.values(groups).sort((a, b) => b.chars - a.chars),
  }
}

export function apply(ctx) {
  // ── ① 瀑布拦截：在官方组装流程里删掉被禁用的段（真实生效）──────────
  ctx.effect(() => ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
    try {
      if (bypassDepth > 0) return next()   // dump 取全量视图期间不过滤
      const cfg = loadConfig()
      const keep = (arr, deny) => (Array.isArray(arr) && deny.length > 0)
        ? arr.filter((x) => !deny.includes(x && x.name))
        : arr
      if (assembly) {
        if (Array.isArray(assembly.sections)) assembly.sections = keep(assembly.sections, cfg.sections)
        if (Array.isArray(assembly.contexts)) assembly.contexts = keep(assembly.contexts, cfg.contexts)
        if (Array.isArray(assembly.tools)) assembly.tools = keep(assembly.tools, cfg.tools)
        if (assembly.variables && cfg.variables.length > 0) for (const k of cfg.variables) delete assembly.variables[k]
      }
    } catch { /* 过滤失败绝不能影响主流程：原样透传 */ }
    return next()
  }), 'prompt-injector: 段开关拦截')

  // ── ② HTTP API ───────────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname.slice(PREFIX.length) || '/'

      if (req.method === 'GET' && path === '/api/health') {
        return json(res, { ok: true, service: 'prompt-injector', disabled: loadConfig() })
      }

      if (req.method === 'GET' && path === '/api/dump') {
        const sessionId = url.searchParams.get('sessionId') || undefined
        const cfg = loadConfig()
        try {
          // ⚠️ assemble() 返回的是**已过滤**结果（被禁的段根本不在里面）。
          // 若直接展示，用户禁掉一段后就再也看不到它、无法恢复 —— 开关必须可逆。
          // 因此这里再组装一次"未过滤"的完整视图（用独立 ctx 副本，不改全局状态），
          // 以完整视图为准展示，并用 cfg 标注每段的启用状态。
          const full = await assembleUnfiltered(ctx, sessionId)
          const assembly = full ?? await ctx.systemPrompt.assemble({ scope: scopeOf(ctx, sessionId) })
          const wrap = (arr, deny) => (arr ?? []).map((x) => ({
            name: x.name,
            origin: originOf(x.name),
            chars: (x.text ?? '').length,
            enabled: !deny.includes(x.name),
            text: x.text ?? '',
          }))
          const sections = wrap(assembly.sections, cfg.sections)
          const contexts = wrap(assembly.contexts, cfg.contexts)
          const tools = (assembly.tools ?? []).map((t) => ({
            name: t.name,
            chars: (t.description ?? '').length + JSON.stringify(t.parameters ?? {}).length,
            enabled: !cfg.tools.includes(t.name),
            text: `# ${t.name}\n\n${t.description ?? ''}\n\n参数 schema:\n${JSON.stringify(t.parameters ?? {}, null, 2)}`,
          }))
          const variables = Object.entries(assembly.variables ?? {}).map(([k, v]) => ({
            name: k, chars: (v ?? '').length, enabled: !cfg.variables.includes(k), text: v ?? '',
          }))
          const sum = (arr) => arr.reduce((n, x) => n + x.chars, 0)
          const on = (arr) => arr.filter((x) => x.enabled)
          return json(res, {
            ok: true,
            at: new Date().toISOString(),
            sessionId: sessionId ?? null,
            disabled: cfg,
            total: { sections: sections.length, contexts: contexts.length, tools: tools.length, variables: variables.length },
            chars: { sections: sum(sections), contexts: sum(contexts), tools: sum(tools), variables: sum(variables) },
            enabledChars: { sections: sum(on(sections)), contexts: sum(on(contexts)), tools: sum(on(tools)), variables: sum(on(variables)) },
            grandChars: sum(sections) + sum(contexts) + sum(tools) + sum(variables),
            enabledGrandChars: sum(on(sections)) + sum(on(contexts)) + sum(on(tools)) + sum(on(variables)),
            sections, contexts, tools, variables,
          })
        } catch (e) {
          return json(res, { ok: false, error: String(e && e.message ? e.message : e) }, 500)
        }
      }

      if (req.method === 'POST' && path === '/api/toggle') {
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { /* ignore */ }
        const kind = String(body.kind || '')
        const name = String(body.name || '')
        const enabled = body.enabled === true
        if (!KINDS.includes(kind) || !name) {
          return json(res, { ok: false, error: 'kind 必须是 sections/contexts/tools/variables 且 name 非空' }, 400)
        }
        const cfg = loadConfig()
        const set = new Set(cfg[kind])
        if (enabled) set.delete(name); else set.add(name)
        cfg[kind] = [...set]
        try { saveConfig(cfg) } catch (e) { return json(res, { ok: false, error: `写入失败: ${e}` }, 500) }
        return json(res, { ok: true, kind, name, enabled, disabled: cfg })
      }

      if (req.method === 'POST' && path === '/api/reset') {
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { /* ignore */ }
        const kind = body.kind ? String(body.kind) : null
        const cfg = loadConfig()
        if (kind && KINDS.includes(kind)) cfg[kind] = []
        else for (const k of KINDS) cfg[k] = []
        try { saveConfig(cfg) } catch (e) { return json(res, { ok: false, error: `写入失败: ${e}` }, 500) }
        return json(res, { ok: true, disabled: cfg })
      }

      // ── 会话注入类消息（skill-catalog / AGENTS.md / memgas / 运行时上下文 …）──
      // 第一版整类漏掉了它们：这些内容**不是**经 systemPrompt 组装的，
      // 而是以 source.kind='plugin'|'skill-catalog'|'agent-instructions' 的 UserMessage 注入会话。
      if (req.method === 'GET' && path === '/api/session-injections') {
        const sessionId = url.searchParams.get('sessionId') || url.searchParams.get('session')
        const limit = Math.min(Number(url.searchParams.get('limit') || 200), 500)
        try {
          const x = await readSessionInjections(ctx, sessionId, limit)
          return json(res, { ok: true, sessionId: x.sessionId, groups: x.groups, total: x.total })
        } catch (e) {
          return json(res, { ok: false, error: String(e && e.message ? e.message : e) }, 500)
        }
      }

      if (req.method === 'GET' && path === '/api/agents') {
        const home = process.env.DSH_HOME || join(homedir(), '.dsh')
        const files = [
          { path: join(home, 'AGENTS.md'), label: 'AGENTS.md（精简版，每轮注入）' },
          { path: join(home, 'AGENTS-DETAILS.md'), label: 'AGENTS-DETAILS.md（全文版，按需读取）' },
        ]
        const out = files.map((f) => {
          if (!existsSync(f.path)) return { ...f, exists: false, chars: 0, text: '' }
          try { const t = readFileSync(f.path, 'utf8'); return { ...f, exists: true, chars: t.length, text: t } }
          catch (e) { return { ...f, exists: false, chars: 0, text: '', error: String(e) } }
        })
        return json(res, { ok: true, files: out })
      }

      return json(res, { ok: false, error: 'not found' }, 404)
    },
  }), 'prompt-injector: prompt dump + toggle API')
}
