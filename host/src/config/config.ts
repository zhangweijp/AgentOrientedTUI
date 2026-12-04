/**
 * Config - 项目配置管理模块
 *
 * - MCP 服务器配置持久化（存储于 ~/.agentina/mcp.json）
 * - IM 配置持久化（存储于 ~/.agentina/im.json）
 * - 供 mcp/index.ts 和 trpc/router.ts 使用
 */

import fs from "fs/promises"
import { readFileSync } from "node:fs"
import path from "path"
import os from "os"
import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import type { LLMConfig, ModelInputLimits } from "@aotui/agent-driver-v2"

import { ImConfig } from "./im-schema.js"
import { Mcp, McpConfig } from "./mcp-schema.js"

export interface Info {
  $schema?: string
  im?: ImConfig
  mcp?: Record<string, Mcp>
  skills?: {
    enabled?: boolean
    disabledSkills?: string[]
  }
  prompts?: {
    templates?: Array<{
      id: string
      name: string
      content: string
      updatedAt?: number
      createdAt?: number
    }>
  }
  experimental?: {
    mcp_timeout?: number
    contextCompaction?: {
      enabled?: boolean
      minMessages?: number
      keepRecentMessages?: number
      hardFallbackThresholdTokens?: number
    }
    [key: string]: unknown
  }
  agents?: {
    list: Array<{
      id: string
      name: string
      prompt: string
      modelId: string
      enabledApps: string[]
      enabledSkills: Record<string, string[]>
      enabledMCPs: string[]
      disabledMcpTools?: string[]
    }>
    activeAgentId?: string | null
  }
  [key: string]: unknown
}

export interface TuiInfo {
  apps?: Record<string, unknown>
  modelInputLimits?: Record<string, ModelInputLimits>
  toolSchemaModes?: Record<string, NonNullable<LLMConfig['provider']['toolSchemaMode']>>
  [key: string]: unknown
}

// ─── 配置文件路径 ─────────────────────────────────────────────────────────────

/** 全局 MCP 配置文件路径 (~/.agentina/mcp.json) */
function getGlobalConfigPath(): string {
  return path.join(os.homedir(), ".agentina", "mcp.json")
}

/** 全局 TUI 配置文件路径 (~/.agentina/config.json) */
function getTuiConfigPath(): string {
  return path.join(os.homedir(), ".agentina", "config.json")
}

/** 全局 IM 配置文件路径 (~/.agentina/im.json) */
function getImConfigPath(): string {
  return path.join(os.homedir(), ".agentina", "im.json")
}

// ─── JSONC 预处理器（单遍字符级状态机）────────────────────────────────────────

/**
 * 单遍字符级状态机，同时完成：
 *   1. JSONC 注释剥离（单行注释和块注释），正确跳过字符串内容
 *   2. JSON 字符串值中裸控制字符转义（0x00-0x1F）
 *
 * 核心原则：只有在字符串外部才识别注释，避免将 URL 中的双斜杠误删。
 */
function preprocessJsonc(text: string): string {
  const out: string[] = []
  let i = 0
  let inString = false
  let escaped = false

  while (i < text.length) {
    const ch = text[i]
    const code = text.charCodeAt(i)

    if (inString) {
      // 上一字符是反斜杠 → 当前字符是转义序列的第二个字符，原样输出
      if (escaped) {
        out.push(ch)
        escaped = false
        i++
        continue
      }
      // 反斜杠 → 开启转义
      if (ch === "\\") {
        out.push(ch)
        escaped = true
        i++
        continue
      }
      // 关闭字符串
      if (ch === '"') {
        inString = false
        out.push(ch)
        i++
        continue
      }
      // 裸控制字符（换行、回车、制表符等）→ 转义为 JSON 合法序列
      if (code < 0x20) {
        if (code === 0x0a) out.push("\\n")
        else if (code === 0x0d) out.push("\\r")
        else if (code === 0x09) out.push("\\t")
        else {
          const hex = code.toString(16).padStart(4, "0")
          out.push("\\u" + hex)
        }
        i++
        continue
      }
      out.push(ch)
      i++
      continue
    }

    // ── 字符串外 ──────────────────────────────────────────────────────
    // 进入字符串
    if (ch === '"') {
      inString = true
      out.push(ch)
      i++
      continue
    }

    // 单行注释 //
    if (ch === "/" && i + 1 < text.length && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }

    // 块注释 /* ... */
    if (ch === "/" && i + 1 < text.length && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && i + 1 < text.length && text[i + 1] === "/")) {
        i++
      }
      if (i === text.length) throw new SyntaxError("Unterminated block comment")
      out.push(" ")
      i += 2 // 跳过 */
      continue
    }

    out.push(ch)
    i++
  }

  return out.join("")
}

// ─── 内部读取函数 ─────────────────────────────────────────────────────────────

async function readConfigFile(filepath: string): Promise<Info> {
  try {
    const text = await fs.readFile(filepath, "utf8")
    return JSON.parse(preprocessJsonc(text)) as Info
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw err
  }
}

async function readTuiConfigFile(filepath: string): Promise<TuiInfo> {
  let text: string
  try {
    text = await fs.readFile(filepath, "utf8")
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw tuiConfigError("CONFIG_READ_FAILED", filepath, err)
  }
  return parseTuiConfigFile(text, filepath)
}

function parseTuiConfigFile(text: string, filepath: string): TuiInfo {
  try {
    const config: unknown = JSON.parse(preprocessJsonc(text))
    if (!isConfigObject(config)) throw new TypeError("Expected a configuration object")
    if (config.apps !== undefined && !isConfigObject(config.apps)) {
      throw new TypeError("Expected apps to be an object")
    }
    return config as TuiInfo
  } catch (err) {
    throw tuiConfigError("CONFIG_INVALID", filepath, err)
  }
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function tuiConfigError(code: string, filepath: string, cause?: unknown) {
  const reason = cause instanceof Error ? `: ${cause.message}` : ""
  return Object.assign(new Error(`${code} ${filepath}${reason}`, { cause }), { code, path: filepath })
}

const require = createRequire(import.meta.url)

async function resolveTuiConfigPath(filepath: string) {
  const absolute = path.resolve(filepath)
  let target = absolute
  try {
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    try {
      target = await fs.realpath(absolute)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      const entry = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return undefined
      })
      if (entry?.isSymbolicLink()) throw new Error("The configuration link has no target")
      target = path.join(await fs.realpath(path.dirname(absolute)), path.basename(absolute))
    }
    return target
  } catch (err) {
    throw tuiConfigError("CONFIG_WRITE_FAILED", target, err)
  }
}

function lockTuiConfig(target: string) {
  const lockPath = `${target}.lock`
  try {
    // The sidecar only supplies SQLite's local file lock. It contains no tables or config data.
    // Keep the inode in place so all writers coordinate on it. Process exit releases the lock.
    const Database = require("better-sqlite3") as new (file: string, options: { timeout: number }) => {
      exec(statement: string): unknown
      close(): void
    }
    const lock = new Database(lockPath, { timeout: 0 })
    try {
      lock.exec("BEGIN IMMEDIATE")
    } catch (err) {
      lock.close()
      const code = (err as { code?: string }).code
      if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
        throw tuiConfigError("CONFIG_CONFLICT", target, new Error("Another writer is updating this file. Retry when it finishes."))
      }
      throw err
    }
    return () => {
      try { lock.close() } catch (error) {
        console.warn(tuiConfigError("CONFIG_LOCK_RELEASE_FAILED", lockPath, error))
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "CONFIG_CONFLICT") throw err
    throw tuiConfigError("CONFIG_WRITE_FAILED", target, err)
  }
}

// ─── Config namespace ─────────────────────────────────────────────────────────

function readMcp(config: Info) {
  const entries: Array<[string, Mcp]> = []
  const invalid: Array<[string, string]> = []
  const issues: string[] = []
  const servers: unknown = config.mcp
  if (servers != null && typeof servers === "object" && !Array.isArray(servers)) {
    for (const [name, value] of Object.entries(servers)) {
      const parsed = Mcp.safeParse(value)
      if (name && parsed.success) entries.push([name, parsed.data])
      else {
        const message = `MCP server "${name}" has invalid settings. Reconfigure or explicitly import it in Settings → MCP.`
        invalid.push([name, message])
        issues.push(message)
      }
    }
  } else if (servers !== undefined) {
    issues.push("Invalid mcp section in ~/.agentina/mcp.json. Reconfigure it in Settings → MCP.")
  }
  return { mcp: Object.fromEntries(entries), invalid: Object.fromEntries(invalid), issues, timeout: config.experimental?.mcp_timeout }
}

export namespace Config {
  export type InfoType = Info

  export async function getGlobal(): Promise<Info> {
    const { im: _im, ...config } = await readConfigFile(getGlobalConfigPath())
    return { ...config, mcp: readMcp(config).mcp }
  }

  export async function getMcp() {
    return readMcp(await readConfigFile(getGlobalConfigPath()))
  }

  export async function get(): Promise<Info> {
    const [global, { im }] = await Promise.all([getGlobal(), getGlobalIm()])
    return { ...global, im }
  }

  function hasExistingImChannels(rawIm: unknown): boolean {
    if (!isConfigObject(rawIm) || !isConfigObject(rawIm.channels)) return false
    return Object.keys(rawIm.channels).length > 0
  }

  export async function getGlobalIm(): Promise<{
    im: ImConfig
    issue?: string
    configPath?: string
    requiresManualMigration?: boolean
  }> {
    const filepath = getImConfigPath()
    let file: Info
    try {
      file = await readConfigFile(filepath)
    } catch (error) {
      console.error("[IM] Cannot read im.json:", error instanceof Error ? error.name : "read error")
      return {
        im: { enabled: false },
        configPath: filepath,
        requiresManualMigration: true,
        issue: `Could not read ${filepath}. Fix the JSON syntax in place so existing IM accounts are not overwritten.`,
      }
    }

    if (file && !Array.isArray(file) && typeof file === "object" && file.im === undefined) {
      return { im: {} }
    }

    const parsed = ImConfig.safeParse(file?.im)
    if (parsed.success) return { im: parsed.data }

    const requiresManualMigration = hasExistingImChannels(file?.im)
    const firstIssue = parsed.error.issues[0]
    const rawPath = firstIssue?.path.map(String) ?? []
    const unrecognizedKeys = firstIssue && "keys" in firstIssue && Array.isArray(firstIssue.keys)
      ? firstIssue.keys.map(String)
      : []

    if (rawPath.length === 1 && rawPath[0] === "channels" && unrecognizedKeys.includes("lark")) {
      return {
        im: { enabled: false },
        configPath: filepath,
        requiresManualMigration,
        issue: `Invalid ${filepath} configuration at im.channels.lark: separate channels.lark is unsupported; migrate Lark accounts in place under im.channels.feishu with domain: "lark" (or remove im.channels.lark) in ${filepath} so existing Feishu accounts are preserved.`,
      }
    }

    const location = rawPath.join(".")
    if (rawPath[rawPath.length - 1] === "dmPolicy") {
      let current: unknown = file?.im
      for (const segment of rawPath) {
        current = current && typeof current === "object" ? (current as Record<string, unknown>)[segment] : undefined
      }
      if (current === "pairing") {
        return {
          im: { enabled: false },
          configPath: filepath,
          requiresManualMigration,
          issue: `Invalid ${filepath} configuration at im.${location}: dmPolicy "pairing" is unsupported; edit ${filepath} in place to change it to "allowlist" or "open" so existing IM accounts are preserved.`,
        }
      }
    }

    const detailedLocation = unrecognizedKeys.length > 0
      ? [...rawPath, unrecognizedKeys[0]].join(".")
      : location
    return {
      im: { enabled: false },
      configPath: filepath,
      requiresManualMigration,
      issue: requiresManualMigration
        ? `Invalid ${filepath} configuration${detailedLocation ? ` at im.${detailedLocation}` : ""}. Edit ${filepath} in place to fix it (or Reconfigure IM after migrating existing channel accounts).`
        : `Invalid ${filepath} configuration${detailedLocation ? ` at im.${detailedLocation}` : ""}. Reconfigure IM in Settings using enabled and save.`,
    }
  }

  export async function replaceGlobalIm(im: ImConfig): Promise<void> {
    const valid = ImConfig.parse(im)
    const filepath = getImConfigPath()
    await fs.mkdir(path.dirname(filepath), { recursive: true })

    let schema: string | undefined
    let existing: Info | undefined
    try {
      existing = await readConfigFile(filepath)
      schema = existing?.$schema
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw Object.assign(
          new Error(`Refusing to overwrite unreadable IM config at ${filepath}. Fix ${filepath} in place first so existing accounts are not lost.`),
          { code: "IM_CONFIG_MIGRATION_REQUIRED", path: filepath },
        )
      }
      throw error
    }
    if (existing?.im !== undefined && !ImConfig.safeParse(existing.im).success && hasExistingImChannels(existing.im)) {
      throw Object.assign(
        new Error(`Refusing to overwrite invalid IM config at ${filepath} while existing channel accounts remain on disk. Migrate ${filepath} in place first so existing Feishu/Lark accounts are preserved.`),
        { code: "IM_CONFIG_MIGRATION_REQUIRED", path: filepath },
      )
    }
    await fs.writeFile(filepath, JSON.stringify({ $schema: schema, im: valid }, null, 2), "utf8")
  }

  // Queue complete read/modify/write operations for settings that share mcp.json.
  let globalWrites = Promise.resolve()
  function writeGlobal(edit: (existing: Info) => Info): Promise<Info> {
    const filepath = getGlobalConfigPath()
    const written = globalWrites.then(async () => {
      const existing = await readConfigFile(filepath)
      const next = edit(existing)
      await fs.mkdir(path.dirname(filepath), { recursive: true })
      await fs.writeFile(filepath, JSON.stringify(next, null, 2), "utf8")
      return next
    })
    globalWrites = written.then(() => {}, () => {})
    return written
  }

  export function updateGlobal(patch: Partial<Info> | ((existing: Info) => Partial<Info>)): Promise<Info> {
    return writeGlobal(existing => {
      const changes = typeof patch === "function" ? patch(existing) : patch
      const merged: Info = { ...existing }
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) continue
        if (key === "mcp") merged.mcp = { ...existing.mcp, ...McpConfig.parse(value) }
        else merged[key] = value
      }
      return merged
    })
  }

  export function replaceGlobalMcp(mcp: NonNullable<Info["mcp"]>): Promise<Info> {
    return writeGlobal(existing => ({ ...existing, mcp: McpConfig.parse(mcp) }))
  }

  export function getTuiConfig(filepath = getTuiConfigPath()): Promise<TuiInfo> {
    return readTuiConfigFile(filepath)
  }

  /** Read the current catalog and synchronously register from it under the existing writer lock. */
  export async function withCurrentTuiConfig<T>(use: (config: TuiInfo, filename: string) => T, filepath = getTuiConfigPath()): Promise<T> {
    const target = await resolveTuiConfigPath(filepath)
    const unlock = lockTuiConfig(target)
    try {
      let text: string
      try { text = readFileSync(target, "utf8") } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return use({}, target)
        throw tuiConfigError("CONFIG_READ_FAILED", target, err)
      }
      return use(parseTuiConfigFile(text, target), target)
    } finally {
      unlock()
    }
  }

  export async function updateTuiConfig<T>(edit: (config: TuiInfo, filename: string) => T, filepath = getTuiConfigPath()): Promise<T> {
    const target = await resolveTuiConfigPath(filepath)
    const unlock = lockTuiConfig(target)
    try {
      const config = await readTuiConfigFile(target)
      const result = edit(config, target)
      const temporary = `${target}.${randomUUID()}.tmp`
      try {
        const original = await fs.stat(target).catch(err => {
          if (err.code !== "ENOENT") throw err
          return undefined
        })
        await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
          flag: "wx", mode: original ? original.mode & 0o777 : 0o600,
        })
        await fs.rename(temporary, target)
      } catch (err) {
        await fs.rm(temporary, { force: true }).catch(() => {})
        throw tuiConfigError("CONFIG_WRITE_FAILED", target, err)
      }
      return result
    } finally {
      unlock()
    }
  }
}
