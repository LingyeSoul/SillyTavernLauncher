/**
 * ← src/features/extensions/extension_manager.py（1:1 语义移植）
 *
 * 安全纪律（设计计划 §7：安全逻辑 1:1 + 测试）：
 * - 名称正则 ^[A-Za-z0-9_-]+$（斜杠/引号/shell 元字符全部拒绝）。
 * - realpath 遏制：目标路径必须落在受管目录内（commonpath 语义）。
 * - git URL 校验：仅无凭据的 http(s) + hostname；git clone 走参数数组。
 * - Zip-Slip：解压前逐 entry realpath 遏制检查，越界 entry 抛错。
 *
 * DEVIATION: git clone 增加 --depth 1（任务规格：浅克隆加速，非安全逻辑，
 *   Python 无此参数）。
 * DEVIATION: Python shutil.rmtree 的 onerror 回调处理 Windows 只读文件；
 *   TS 侧失败时先 chmod 整棵树再重试（等价语义）。
 * DEVIATION: 临时目录解压使用 fs.mkdtempSync（Python tempfile.TemporaryDirectory
 *   语义一致，均自动清理）。
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { unzipSync } from 'fflate'
import { getConfigStore, type EnvMode } from './configStore'
import { StConfig, getStConfig } from './stConfig'
import { checkStInstalled } from './env'
import { logError } from './errorLog'
import { resolveGitExecutable } from './git'
import { createIsoGitOps } from './isoGit'
import {
  activeMirrorHost,
  applyMirrorPrefix,
  createMirrorPingProbe,
  createMirrorProbe,
  failoverMirror,
  isNetworkFailureText,
  type MirrorFailoverOutcome,
} from './mirrors'
import { isDirSync, realpathBestEffort } from './atomicFs'
import { spawnAsync } from './runtime'
import type { BoolMessage, RepoUpdateStatus } from './types'

export type { RepoUpdateState, RepoUpdateStatus } from './types'

// ---------------------------------------------------------------------------
// 类型（← ExtensionType / ExtensionInfo）
// ---------------------------------------------------------------------------

export type ExtensionType = 'global' | 'user'
/** 安装落点：全局/用户客户端扩展，或服务端插件（SillyTavern/plugins） */
export type InstallTarget = ExtensionType | 'server'

export interface ExtensionManifest {
  display_name?: string
  version?: string
  [key: string]: unknown
}

export interface ExtensionInfo {
  name: string
  path: string
  extType: ExtensionType
  manifest: ExtensionManifest | null
  isValid: boolean
  errorMsg: string
  /** 是否为 Git 检出（扫描时探测 .git；false = ZIP/手工安装，无更新来源） */
  isGitRepo?: boolean
}

/** 服务端插件条目（SillyTavern/plugins 下的目录或单个 .js/.cjs/.mjs 文件） */
export interface ServerPluginInfo {
  name: string
  path: string
  entryType: 'directory' | 'file'
  manifest: ExtensionManifest | null
  isValid: boolean
  errorMsg: string
  isGitRepo: boolean
}

/** 派生展示字段（← ExtensionInfo @property display_name/version/...） */
export function extensionDisplayFields(ext: {
  name: string
  manifest: ExtensionManifest | null
}): {
  displayName: string
  version: string
  description: string
  author: string
} {
  const author = ext.manifest?.author
  let authorName = '未知'
  if (typeof author === 'string') {
    authorName = author
  } else if (
    typeof author === 'object' &&
    author !== null &&
    'name' in author &&
    typeof author.name === 'string' &&
    author.name.length > 0
  ) {
    // package.json 的 author 常为 { name, email } 对象（服务端插件）
    authorName = author.name
  }
  return {
    displayName:
      typeof ext.manifest?.display_name === 'string' ? ext.manifest.display_name : ext.name,
    version: typeof ext.manifest?.version === 'string' ? ext.manifest.version : '未知',
    description: typeof ext.manifest?.description === 'string' ? ext.manifest.description : '',
    author: authorName,
  }
}

// ---------------------------------------------------------------------------
// 常量与校验（安全逻辑 1:1）
// ---------------------------------------------------------------------------

export const GLOBAL_EXT_DIR = 'SillyTavern/public/scripts/extensions/third-party'
export const USER_EXT_DIR = 'SillyTavern/data/default-user/extensions'
/** 服务端插件目录（SillyTavern 启动时加载：目录包或单个 .js/.cjs/.mjs） */
export const SERVER_PLUGIN_DIR = 'SillyTavern/plugins'
/** ← EXTENSION_NAME_RE */
export const EXTENSION_NAME_RE = /^[A-Za-z0-9_-]+$/
/** 服务端插件名：允许点（.js / package 风格目录），仍拒绝路径分隔符与 .. */
export const SERVER_PLUGIN_NAME_RE = /^[A-Za-z0-9._-]+$/
/** plugins/ 根下的非插件文件（ST 自身包标记 / 占位符），不得出现在列表或删除目标里 */
export const SERVER_PLUGIN_RESERVED_NAMES: Readonly<Record<string, true>> = {
  '.gitkeep': true,
  'package.json': true,
  'package-lock.json': true,
}

export class ExtensionNameError extends Error {}
export class ExtensionPathError extends Error {}

/** ← _validate_extension_name：strip + 白名单，非法抛 ValueError 等价异常 */
export function validateExtensionName(name: string): string {
  const normalized = name.trim()
  if (!normalized || !EXTENSION_NAME_RE.test(normalized)) {
    throw new ExtensionNameError('扩展名称只能包含字母、数字、下划线和短横线')
  }
  return normalized
}

/** 服务端插件名校验（点号合法；. / .. 与路径分隔符一律拒绝） */
export function validateServerPluginName(name: string): string {
  const normalized = name.trim()
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    !SERVER_PLUGIN_NAME_RE.test(normalized)
  ) {
    throw new ExtensionNameError('插件名称只能包含字母、数字、点、下划线和短横线')
  }
  return normalized
}

/**
 * 路径遏制：path 必须等于 base 或位于 base + sep 之下
 * （← os.path.commonpath((base, path)) == base 的宽松等价；
 *   Python commonpath 在不同盘符时抛 ValueError，此处同样判为越界）。
 */
export function isPathUnder(base: string, path: string): boolean {
  if (path === base) return true
  return path.startsWith(base + sep)
}

/** ← _safe_extension_path：校验名称 + realpath 遏制 */
export function safeExtensionPath(targetDir: string, name: string): string {
  const normalizedName = validateExtensionName(name)
  const realTargetDir = realpathBestEffort(targetDir)
  // realpath 语义与 Python 一致：不存在时词法解析（消除 .. / .）
  const targetPath = realpathBestEffort(join(realTargetDir, normalizedName))
  // join 后 realpath：若 name 含 ..（正则已拒绝斜杠，防御性兜底）会逃逸
  if (!isPathUnder(realTargetDir, targetPath)) {
    throw new ExtensionPathError('扩展路径超出受管目录')
  }
  return targetPath
}

/** 服务端插件路径遏制：名称白名单 + realpath 必须落在 plugins/ 内 */
export function safeServerPluginPath(pluginDir: string, name: string): string {
  const normalizedName = validateServerPluginName(name)
  const realPluginDir = realpathBestEffort(pluginDir)
  const targetPath = realpathBestEffort(join(realPluginDir, normalizedName))
  if (!isPathUnder(realPluginDir, targetPath)) {
    throw new ExtensionPathError('插件路径超出受管目录')
  }
  return targetPath
}

// ---------------------------------------------------------------------------
// git 可执行解析（← _get_git_command 的目录语义 → exe 路径）
// ---------------------------------------------------------------------------

export interface GitRunnerResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
}

export type GitRunner = (
  args: string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<GitRunnerResult>

/** git 网络操作超时（毫秒）：克隆/抓取/更新卡死时不能无限占住安装流程 */
const GIT_NETWORK_TIMEOUT_MS = 120_000

/** 默认实现：复用 git.ts 的可执行解析（env_mode 决定系统/便携 git；
 *  embedded 扩展安装不走本 runner——installFromGit 按 env_mode 路由 IsoGitOps 浅克隆） */
const defaultGitRunner: GitRunner = async (args, cwd, signal) => {
  const gitExe = resolveGitExecutable()
  const proc = spawnAsync({ cmd: [gitExe, ...args], cwd, windowsHide: true })
  let timedOut = false
  const timeoutMessage = (detail: string): string =>
    `Git 操作超时（超过 ${GIT_NETWORK_TIMEOUT_MS}ms），已终止 git 进程${detail.trim() ? `: ${detail.trim()}` : ''}`
  const abort = (): void => {
    try {
      proc.kill()
    } catch {
      // 已退出
    }
  }
  signal?.addEventListener('abort', abort, { once: true })
  // 超时后不等待输出流收尾：Windows 下 git 的孙进程（remote helper）可能仍持有
  // stderr 管道，只 kill git 等待流会无限挂起——用 race 在 120s 到点即按失败返回
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  const timeoutDone = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true
      abort()
      reject(new Error('git clone timeout'))
    }, GIT_NETWORK_TIMEOUT_MS)
  })
  const collected = Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  // 超时先返回后 collected 才 rejection 属于预期（进程已被杀）——挂观察者防 unhandled
  collected.catch(() => undefined)
  try {
    const [exitCode, stdout, stderr] = await Promise.race([collected, timeoutDone])
    if (timedOut) {
      return { ok: false, exitCode, stdout, stderr: timeoutMessage(stderr) }
    }
    return { ok: exitCode === 0, exitCode, stdout, stderr }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      // 超时 reject 与流读取异常都走这里——超时语义必须保留，不能退化成普通错误
      stderr: timedOut ? timeoutMessage('') : errorMsg,
    }
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer)
    signal?.removeEventListener('abort', abort)
  }
}

// ---------------------------------------------------------------------------
// 目录/文件工具
// ---------------------------------------------------------------------------

/**
 * ← delete_extension 的 on_rm_error：Windows 只读文件先 chmod 再删。
 * 整树先常规删除，EPERM/EBUSY 时 chmod 全树后重试。
 */
function removeTree(path: string, ignoreErrors = false): void {
  try {
    rmSync(path, { recursive: true, force: true })
    return
  } catch (err) {
    if (ignoreErrors) return
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOTEMPTY') {
      throw err
    }
  }
  // 只读文件兜底：chmod 整棵树后重试
  const walk = (dir: string): void => {
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const child = join(dir, entry)
      if (isDirSync(child)) walk(child)
      else {
        try {
          // ← os.chmod(path, stat.S_IWRITE)：清只读位
          chmodSync(child, 0o200)
        } catch {
          // 忽略单个文件失败，rmSync force 再兜底
        }
      }
    }
    try {
      chmodSync(dir, 0o200)
    } catch {
      // 忽略
    }
  }
  walk(path)
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (err) {
    if (!ignoreErrors) throw err
  }
}

/** ← shutil.move（同卷 rename；跨设备/被占用时回退 copy + rm） */
function moveTree(src: string, dest: string): void {
  try {
    renameSync(src, dest)
  } catch {
    cpSync(src, dest, { recursive: true, force: true })
    removeTree(src, true)
  }
}

// ---------------------------------------------------------------------------
// ExtensionManager
// ---------------------------------------------------------------------------

export interface IsoRepoUpdateOps {
  checkRepoUpdate(dir: string): Promise<RepoUpdateStatus>
  pullRepoUpdate(dir: string): Promise<BoolMessage>
}

/** 安装落点规格：客户端扩展与服务端插件共用同一套 Git/ZIP 管线 */
interface InstallTargetSpec {
  targetDir: string
  /** 用户可见名词（扩展 / 服务端插件），用于日志与错误消息 */
  label: string
  validateName: (name: string) => string
  safePath: (name: string) => string
  validateInstalled: (path: string) => boolean
  invalidGitMessage: string
  invalidZipMessage: string
}

type CloneVerification =
  | { ok: true }
  | { ok: false; networkish: boolean; message: string }

export interface ExtensionManagerOptions {
  /** 启动器根目录（默认 process.cwd()，扩展目录相对它拼接） */
  baseDir?: string
  /** 镜像读取（默认 configStore 的 github.mirror；测试注入） */
  getMirror?: () => string
  /** 日志回调 */
  log?: (message: string) => void
  /** git 执行器（测试注入；默认参数数组 + windowsHide） */
  gitRunner?: GitRunner
  /** 环境模式读取（默认 configStore 的 env_mode；测试注入隔离全局单例） */
  getEnvMode?: () => EnvMode
  /** embedded 浅克隆（Phase 4 设计 §8.3；默认 IsoGitOps.cloneDepth；测试注入 mock） */
  isoGitCloneDepth?: (url: string, dir: string, depth?: number) => Promise<BoolMessage>
  /** embedded 通用仓库更新检查/快进（默认 IsoGitOps；测试注入隔离网络） */
  isoRepoUpdate?: IsoRepoUpdateOps
  /** 网络类克隆失败后的镜像兜底（默认 mirrors.failoverMirror + 真实探针；测试注入隔离网络） */
  mirrorFailover?: (reason: string) => Promise<MirrorFailoverOutcome>
}

export class ExtensionManager {
  private readonly baseDir: string
  private readonly getMirror: () => string
  private logFn: (message: string) => void
  private readonly gitRunner: GitRunner
  private readonly getEnvMode: () => EnvMode
  private readonly isoGitCloneDepth: (url: string, dir: string, depth?: number) => Promise<BoolMessage>
  private readonly isoRepoUpdate: IsoRepoUpdateOps
  private readonly mirrorFailover: (reason: string) => Promise<MirrorFailoverOutcome>

  constructor(options: ExtensionManagerOptions = {}) {
    this.baseDir = options.baseDir ?? process.cwd()
    this.getMirror = options.getMirror ?? activeMirrorHost
    this.logFn = options.log ?? (() => undefined)
    this.gitRunner = options.gitRunner ?? defaultGitRunner
    this.getEnvMode =
      options.getEnvMode ?? (() => getConfigStore().get<EnvMode>('env_mode', 'portable'))
    this.isoGitCloneDepth =
      options.isoGitCloneDepth ??
      ((url, dir, depth) => createIsoGitOps({ onLog: (message) => this.log(message) }).cloneDepth(url, dir, depth))
    this.isoRepoUpdate =
      options.isoRepoUpdate ?? createIsoGitOps({ onLog: (message) => this.log(message) })
    this.mirrorFailover =
      options.mirrorFailover ??
      ((reason) =>
        failoverMirror(reason, {
          // 候选探测走 ping（零批量负载）；当前镜像取证走一次真实请求（见 mirrors.ts）
          probe: createMirrorPingProbe(),
          verify: createMirrorProbe(),
        }))
  }

  /** 单例晚到的 log 选项也能生效（原 first-wins 会把后续回调静默丢弃） */
  setLogFn(fn: (message: string) => void): void {
    this.logFn = fn
  }

  private log(message: string): void {
    this.logFn(message)
  }

  getGlobalExtPath(): string {
    return join(this.baseDir, GLOBAL_EXT_DIR)
  }

  getUserExtPath(): string {
    return join(this.baseDir, USER_EXT_DIR)
  }

  getServerPluginPath(): string {
    return join(this.baseDir, SERVER_PLUGIN_DIR)
  }

  /** config.yaml 视图：生产走进程单例（避免双实例互相覆盖），测试/注入 baseDir 走独立实例 */
  private stConfigView(): StConfig {
    return this.baseDir === process.cwd()
      ? getStConfig()
      : new StConfig({ baseDir: join(this.baseDir, 'SillyTavern') })
  }

  /** config.yaml enableServerPlugins 当前值（未安装/读取失败 → false） */
  serverPluginsEnabled(): boolean {
    if (!this.checkStInstalledDir()) return false
    return this.stConfigView().enableServerPlugins
  }

  /** 服务端插件总开关：写入 config.yaml（重启 SillyTavern 生效） */
  setServerPluginsEnabled(enabled: boolean): BoolMessage {
    if (!this.checkStInstalledDir()) {
      return { ok: false, message: 'SillyTavern 未安装，无法修改服务端插件开关' }
    }
    try {
      if (!this.stConfigView().setServerPluginsEnabled(enabled)) {
        return { ok: false, message: 'config.yaml 写入失败，请检查文件权限' }
      }
      const message = `服务端插件已${enabled ? '启用' : '禁用'}（重启 SillyTavern 后生效）`
      this.log(message)
      return { ok: true, message }
    } catch (err) {
      const errorMsg = `修改服务端插件开关失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }

  private extPathOf(extType: ExtensionType): string {
    return extType === 'global' ? this.getGlobalExtPath() : this.getUserExtPath()
  }

  /** ← _check_st_installed（复用 env 服务的探测，package.json + server.js） */
  private checkStInstalledDir(): boolean {
    return checkStInstalled(join(this.baseDir, 'SillyTavern'))
  }

  /** ← _ensure_dir_exists：仅在 SillyTavern 已安装时创建 */
  private ensureDirExists(path: string): void {
    if (!this.checkStInstalledDir()) {
      this.log('SillyTavern 未安装，无法创建扩展目录')
      return
    }
    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true })
      this.log(`创建目录: ${path}`)
    }
  }

  /** ← _validate_managed_extension：声明目录一致才允许操作 */
  private validateManagedExtension(ext: ExtensionInfo): void {
    const targetDir = this.extPathOf(ext.extType)
    const expectedPath = safeExtensionPath(targetDir, ext.name)
    if (realpathBestEffort(ext.path) !== expectedPath) {
      throw new ExtensionPathError('扩展路径不在声明的受管目录中')
    }
  }

  /** ← _load_manifest */
  loadManifest(extPath: string): ExtensionManifest | null {
    return this.loadJsonManifest(join(extPath, 'manifest.json'))
  }

  /** 通用 JSON 清单加载（客户端扩展 manifest.json / 服务端插件 package.json） */
  private loadJsonManifest(manifestPath: string): ExtensionManifest | null {
    if (existsSync(manifestPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (typeof parsed === 'object' && parsed !== null) {
          return parsed as ExtensionManifest
        }
        return null
      } catch (err) {
        console.warn(
          `[extensions] 加载 manifest 失败 ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    return null
  }

  /** ← _is_valid_extension：目录 + (manifest.json | index.js) */
  isValidExtension(extPath: string): boolean {
    if (!isDirSync(extPath)) return false
    return existsSync(join(extPath, 'manifest.json')) || existsSync(join(extPath, 'index.js'))
  }

  /**
   * 服务端插件有效性：package.json main 指向本目录内实际文件，或存在
   * index.js/index.cjs/index.mjs（对齐 ST plugin-loader 的目录加载顺序）。
   */
  isValidServerPlugin(pluginPath: string): boolean {
    if (!isDirSync(pluginPath)) return false
    const manifest = this.loadJsonManifest(join(pluginPath, 'package.json'))
    if (typeof manifest?.main === 'string' && manifest.main.length > 0) {
      const root = realpathBestEffort(pluginPath)
      const mainPath = realpathBestEffort(join(pluginPath, manifest.main))
      if (isPathUnder(root, mainPath) && existsSync(mainPath)) return true
    }
    return ['index.js', 'index.cjs', 'index.mjs'].some((file) =>
      existsSync(join(pluginPath, file)),
    )
  }

  /** ← scan_extensions（含按名称小写排序、隐藏目录跳过） */
  scanExtensions(extType: ExtensionType, signal?: AbortSignal): ExtensionInfo[] {
    const extensions: ExtensionInfo[] = []
    const basePath = this.extPathOf(extType)

    // SillyTavern 未安装时目录不存在，静默返回空列表
    if (!isDirSync(basePath)) {
      return extensions
    }

    this.ensureDirExists(basePath)

    try {
      for (const item of readdirSync(basePath)) {
        if (signal?.aborted) throw signal.reason ?? new Error('扫描已取消')
        const itemPath = join(basePath, item)
        if (isDirSync(itemPath) && !item.startsWith('.')) {
          const isGitRepo = existsSync(join(itemPath, '.git'))
          if (this.isValidExtension(itemPath)) {
            extensions.push({
              name: item,
              path: itemPath,
              extType,
              manifest: this.loadManifest(itemPath),
              isValid: true,
              errorMsg: '',
              isGitRepo,
            })
          } else {
            // 无效扩展但仍然显示
            extensions.push({
              name: item,
              path: itemPath,
              extType,
              manifest: null,
              isValid: false,
              errorMsg: '缺少 manifest.json 或 index.js',
              isGitRepo,
            })
          }
        }
      }
    } catch (err) {
      // signal.reason 非 Error（或消息不同）时，aborted 仍应判定为取消而非扫描失败
      if ((err instanceof Error && err.message === '扫描已取消') || signal?.aborted) throw err
      this.log(`扫描扩展失败: ${err instanceof Error ? err.message : String(err)}`)
    }

    extensions.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    return extensions
  }

  /** ← get_all_extensions */
  getAllExtensions(signal?: AbortSignal): Record<ExtensionType, ExtensionInfo[]> {
    return {
      global: this.scanExtensions('global', signal),
      user: this.scanExtensions('user', signal),
    }
  }

  /**
   * 扫描 SillyTavern/plugins（服务端插件）：目录包读取 package.json，
   * 单文件插件接受 .js/.cjs/.mjs；跳过隐藏项、node_modules 与 ST 自身保留文件。
   */
  scanServerPlugins(signal?: AbortSignal): ServerPluginInfo[] {
    const plugins: ServerPluginInfo[] = []
    const basePath = this.getServerPluginPath()
    if (!isDirSync(basePath)) return plugins
    try {
      for (const item of readdirSync(basePath)) {
        if (signal?.aborted) throw signal.reason ?? new Error('扫描已取消')
        if (
          item.startsWith('.') ||
          item === 'node_modules' ||
          SERVER_PLUGIN_RESERVED_NAMES[item] === true
        ) {
          continue
        }
        const itemPath = join(basePath, item)
        if (isDirSync(itemPath)) {
          const manifest = this.loadJsonManifest(join(itemPath, 'package.json'))
          const isValid = this.isValidServerPlugin(itemPath)
          plugins.push({
            name: item,
            path: itemPath,
            entryType: 'directory',
            manifest,
            isValid,
            errorMsg: isValid ? '' : '缺少可加载入口（package.json main 或 index.js）',
            isGitRepo: existsSync(join(itemPath, '.git')),
          })
        } else if (/\.(?:js|cjs|mjs)$/i.test(item)) {
          plugins.push({
            name: item,
            path: itemPath,
            entryType: 'file',
            manifest: null,
            isValid: true,
            errorMsg: '',
            isGitRepo: false,
          })
        }
      }
    } catch (err) {
      if ((err instanceof Error && err.message === '扫描已取消') || signal?.aborted) throw err
      this.log(`扫描服务端插件失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    plugins.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    return plugins
  }

  /** 删除服务端插件条目（目录或单文件）；重启 SillyTavern 生效 */
  deleteServerPlugin(plugin: ServerPluginInfo): BoolMessage {
    try {
      const name = validateServerPluginName(plugin.name)
      if (SERVER_PLUGIN_RESERVED_NAMES[name] === true) {
        return { ok: false, message: `内置文件不可删除: ${name}` }
      }
      const expectedPath = safeServerPluginPath(this.getServerPluginPath(), name)
      if (realpathBestEffort(plugin.path) !== expectedPath) {
        throw new ExtensionPathError('插件路径不在声明的服务端插件目录中')
      }
      if (!existsSync(expectedPath)) {
        return { ok: false, message: `插件不存在: ${expectedPath}` }
      }
      if (isDirSync(expectedPath)) removeTree(expectedPath)
      else rmSync(expectedPath)
      const message = `已删除服务端插件: ${name}（重启 SillyTavern 后生效）`
      this.log(message)
      return { ok: true, message }
    } catch (err) {
      const errorMsg = `删除服务端插件失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }

  /** 受管根（全局/用户/服务端插件）内的路径才允许更新操作 */
  private isManagedPath(targetPath: string): boolean {
    const realTarget = realpathBestEffort(targetPath)
    return [this.getGlobalExtPath(), this.getUserExtPath(), this.getServerPluginPath()].some(
      (root) => isPathUnder(realpathBestEffort(root), realTarget),
    )
  }

  /** 抓取远端（镜像变更时用显式 URL + refspec，避免改写 remote.origin.url） */
  private async fetchUpdateSource(dir: string): Promise<BoolMessage> {
    const remote = await this.gitRunner(['remote', 'get-url', 'origin'], dir)
    let args = ['fetch', '--quiet', 'origin']
    if (remote.ok) {
      const stored = remote.stdout.trim()
      const effective = this.applyGithubMirror(stored)
      if (effective !== stored) {
        args = ['fetch', '--quiet', effective, '+refs/heads/*:refs/remotes/origin/*']
      }
    }
    const result = await this.gitRunner(args, dir)
    if (!result.ok) {
      return { ok: false, message: `抓取远端失败: ${result.stderr.trim() || '未知错误'}` }
    }
    return { ok: true, message: '抓取完成' }
  }

  /** 远端跟踪分支（@{u} 优先；无 upstream 时回落 origin/<当前分支>） */
  private async resolveUpstreamRef(dir: string): Promise<string | null> {
    const upstream = await this.gitRunner(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      dir,
    )
    if (upstream.ok) {
      const ref = upstream.stdout.trim()
      if (ref.length > 0 && ref !== '@{u}') return ref
    }
    const branch = await this.gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], dir)
    if (!branch.ok) return null
    const name = branch.stdout.trim()
    if (name.length === 0 || name === 'HEAD') return null
    return `origin/${name}`
  }

  private async readCommit(dir: string, ref: string): Promise<string | null> {
    const result = await this.gitRunner(['rev-parse', '--verify', ref], dir)
    const commit = result.stdout.trim()
    return result.ok && commit.length > 0 ? commit : null
  }

  /** 检查单个扩展/服务端插件的更新状态（embedded → isoGit；spawn → git fetch + 祖先比较） */
  async checkUpdate(targetPath: string): Promise<RepoUpdateStatus> {
    if (!this.isManagedPath(targetPath)) {
      return {
        state: 'failed',
        message: '路径不在受管扩展目录内',
        currentCommit: null,
        remoteCommit: null,
      }
    }
    if (this.getEnvMode() === 'embedded') {
      return this.isoRepoUpdate.checkRepoUpdate(targetPath)
    }
    if (!existsSync(join(targetPath, '.git'))) {
      return {
        state: 'not-git',
        message: '非 Git 安装，无法检查更新',
        currentCommit: null,
        remoteCommit: null,
      }
    }
    const fetched = await this.fetchUpdateSource(targetPath)
    if (!fetched.ok) {
      return { state: 'failed', message: fetched.message, currentCommit: null, remoteCommit: null }
    }
    const upstream = await this.resolveUpstreamRef(targetPath)
    if (!upstream) {
      return {
        state: 'failed',
        message: '无法确定远端跟踪分支（未配置 upstream 或 detached HEAD）',
        currentCommit: null,
        remoteCommit: null,
      }
    }
    const local = await this.readCommit(targetPath, 'HEAD')
    const remote = await this.readCommit(targetPath, upstream)
    if (!local || !remote) {
      return {
        state: 'failed',
        message: `无法读取提交（${upstream}）`,
        currentCommit: local,
        remoteCommit: remote,
      }
    }
    if (local === remote) {
      return {
        state: 'up-to-date',
        message: '已是最新版本',
        currentCommit: local,
        remoteCommit: remote,
      }
    }
    const behind = await this.gitRunner(
      ['merge-base', '--is-ancestor', 'HEAD', upstream],
      targetPath,
    )
    if (behind.ok) {
      return {
        state: 'update-available',
        message: `发现新版本（${remote.slice(0, 7)}）`,
        currentCommit: local,
        remoteCommit: remote,
      }
    }
    const ahead = await this.gitRunner(
      ['merge-base', '--is-ancestor', upstream, 'HEAD'],
      targetPath,
    )
    if (ahead.ok) {
      return {
        state: 'local-ahead',
        message: '本地版本领先于远端',
        currentCommit: local,
        remoteCommit: remote,
      }
    }
    return {
      state: 'diverged',
      message: '本地与远端提交历史已分叉，无法自动更新',
      currentCommit: local,
      remoteCommit: remote,
    }
  }

  /** 手动更新：脏工作区拒绝；仅 fast-forward，失败不覆盖本地内容 */
  async updateManagedItem(targetPath: string): Promise<BoolMessage> {
    if (!this.isManagedPath(targetPath)) {
      return { ok: false, message: '路径不在受管扩展目录内' }
    }
    if (this.getEnvMode() === 'embedded') {
      const result = await this.isoRepoUpdate.pullRepoUpdate(targetPath)
      if (result.ok) this.log(result.message)
      return result
    }
    if (!existsSync(join(targetPath, '.git'))) {
      return { ok: false, message: '非 Git 安装，无法更新' }
    }
    const dirty = await this.gitRunner(
      ['status', '--porcelain', '--untracked-files=no'],
      targetPath,
    )
    if (!dirty.ok) {
      return { ok: false, message: `读取工作区状态失败: ${dirty.stderr.trim() || '未知错误'}` }
    }
    if (dirty.stdout.trim().length > 0) {
      return { ok: false, message: '存在未提交的本地修改，已中止更新（请先处理后再试）' }
    }
    const fetched = await this.fetchUpdateSource(targetPath)
    if (!fetched.ok) return { ok: false, message: fetched.message }
    const upstream = await this.resolveUpstreamRef(targetPath)
    if (!upstream) {
      return { ok: false, message: '无法确定远端跟踪分支（未配置 upstream 或 detached HEAD）' }
    }
    const before = await this.readCommit(targetPath, 'HEAD')
    const merged = await this.gitRunner(['merge', '--ff-only', upstream], targetPath)
    if (!merged.ok) {
      return {
        ok: false,
        message: `更新失败: ${merged.stderr.trim() || merged.stdout.trim() || '未知错误'}`,
      }
    }
    const after = await this.readCommit(targetPath, 'HEAD')
    const message =
      before === after
        ? '已是最新版本'
        : `更新成功（${before?.slice(0, 7) ?? '未知'} → ${after?.slice(0, 7) ?? '未知'}）`
    this.log(message)
    return { ok: true, message }
  }

  /** ← delete_extension */
  deleteExtension(ext: ExtensionInfo): BoolMessage {
    try {
      this.validateManagedExtension(ext)
      if (existsSync(ext.path)) {
        // Windows 上需要处理只读文件
        removeTree(ext.path)
        this.log(`已删除扩展: ${ext.name}`)
        return { ok: true, message: `成功删除扩展: ${ext.name}` }
      }
      return { ok: false, message: `扩展目录不存在: ${ext.path}` }
    } catch (err) {
      const errorMsg = `删除扩展失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }

  /** ← move_extension：全局/用户互转 */
  moveExtension(ext: ExtensionInfo, targetType: ExtensionType): BoolMessage {
    if (ext.extType === targetType) {
      return { ok: false, message: '源类型和目标类型相同' }
    }

    try {
      this.validateManagedExtension(ext)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    const targetDir = this.extPathOf(targetType)
    this.ensureDirExists(targetDir)
    const targetPath = safeExtensionPath(targetDir, ext.name)

    if (existsSync(targetPath)) {
      return { ok: false, message: `目标位置已存在同名扩展: ${ext.name}` }
    }

    try {
      moveTree(ext.path, targetPath)
      const typeName = targetType === 'global' ? '全局' : '用户'
      this.log(`已将扩展 ${ext.name} 移动到${typeName}插件目录`)
      return { ok: true, message: `成功将扩展移动到${typeName}插件目录` }
    } catch (err) {
      const errorMsg = `移动扩展失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }

  /** ← _apply_github_mirror：GitHub URL 前置镜像站。
   *  DEVIATION（2026-09-21 镜像增强）：名单与前缀规则收敛到 mirrors.applyMirrorPrefix
   *  （原先此处硬编码 gh-proxy.org / gh.llkk.cc 两站，新增镜像站要同步改三处）。 */
  applyGithubMirror(url: string): string {
    return applyMirrorPrefix(url, this.getMirror())
  }

  /** ← install_from_git 内部的 URL 提取与校验（纯函数便于测试） */
  extractRepoNameFromUrl(url: string): string | null {
    const match = /\/([^/]+?)(?:\.git)?$/.exec(url)
    return match?.[1] ?? null
  }

  /**
   * ← install_from_git 内部的 URL 安全校验：
   * 仅允许无凭据的 HTTP(S) URL（urlsplit 等价语义）。
   */
  validateRepoUrl(url: string): boolean {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      if (!parsed.hostname) return false
      if (parsed.username || parsed.password) return false
      return true
    } catch {
      return false
    }
  }

  /** 客户端扩展安装落点规格 */
  private clientInstallTarget(extType: ExtensionType): InstallTargetSpec {
    const targetDir = this.extPathOf(extType)
    return {
      targetDir,
      label: '扩展',
      validateName: validateExtensionName,
      safePath: (name) => safeExtensionPath(targetDir, name),
      validateInstalled: (path) => this.isValidExtension(path),
      invalidGitMessage:
        '安装的仓库不是有效的 SillyTavern 扩展（缺少 manifest.json 或 index.js）',
      invalidZipMessage:
        'ZIP 文件内容不是有效的 SillyTavern 扩展（缺少 manifest.json 或 index.js）',
    }
  }

  /** 服务端插件安装落点规格（SillyTavern/plugins） */
  private serverInstallTarget(): InstallTargetSpec {
    const targetDir = this.getServerPluginPath()
    return {
      targetDir,
      label: '服务端插件',
      validateName: validateServerPluginName,
      safePath: (name) => safeServerPluginPath(targetDir, name),
      validateInstalled: (path) => this.isValidServerPlugin(path),
      invalidGitMessage:
        '安装的仓库不是有效的 SillyTavern 服务端插件（缺少 package.json main 或 index.js）',
      invalidZipMessage:
        'ZIP 文件内容不是有效的 SillyTavern 服务端插件（缺少 package.json main 或 index.js）',
    }
  }

  /** ← install_from_git */
  async installFromGit(
    repoUrl: string,
    extType: ExtensionType,
    customName?: string,
    signal?: AbortSignal,
  ): Promise<BoolMessage> {
    return this.installGitInto(repoUrl, this.clientInstallTarget(extType), customName, signal)
  }

  /** 从 Git 安装服务端插件（SillyTavern/plugins） */
  async installServerPluginFromGit(
    repoUrl: string,
    customName?: string,
    signal?: AbortSignal,
  ): Promise<BoolMessage> {
    return this.installGitInto(repoUrl, this.serverInstallTarget(), customName, signal)
  }

  /** Git 安装管线（客户端扩展/服务端插件共用；spec 决定落点、名称规则与有效性判定） */
  private async installGitInto(
    repoUrl: string,
    spec: InstallTargetSpec,
    customName?: string,
    signal?: AbortSignal,
  ): Promise<BoolMessage> {
    // 应用镜像
    const originalUrl = repoUrl
    repoUrl = this.applyGithubMirror(repoUrl)
    if (originalUrl !== repoUrl) {
      this.log(`使用镜像: ${repoUrl}`)
    }

    // 只允许无凭据的 HTTP(S) URL；命令使用参数列表执行，不经过 shell。
    if (!this.validateRepoUrl(repoUrl)) {
      return { ok: false, message: `无效的仓库 URL: ${repoUrl}` }
    }

    this.ensureDirExists(spec.targetDir)

    // 从 URL 提取名称
    let extName: string
    if (customName) {
      extName = customName
    } else {
      const extracted = this.extractRepoNameFromUrl(repoUrl)
      if (!extracted) {
        return { ok: false, message: `无法从 URL 提取${spec.label}名称，请提供自定义名称` }
      }
      extName = extracted
    }

    let targetPath: string
    try {
      extName = spec.validateName(extName)
      targetPath = spec.safePath(extName)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    // 检查是否已存在
    if (existsSync(targetPath)) {
      return { ok: false, message: `${spec.label}已存在: ${extName}` }
    }

    const verify = (path: string): CloneVerification => this.verifyCloned(path, spec)
    try {
      this.log(`正在从 Git 安装${spec.label}: ${extName}`)
      let attempt = await this.attemptClone(repoUrl, targetPath, verify, signal)
      // 网络类克隆失败 → 取证式镜像兜底（探活当前镜像，确不可达才切换）后重试一次；
      // 手动模式/当前镜像仍可达时不动配置，按原样回报失败
      if (!attempt.ok && attempt.networkish) {
        const outcome = await this.mirrorFailover(attempt.message)
        this.log(outcome.message)
        if (outcome.switched) {
          if (existsSync(targetPath)) removeTree(targetPath, true)
          attempt = await this.attemptClone(
            this.applyGithubMirror(originalUrl),
            targetPath,
            verify,
            signal,
          )
        }
      }
      if (attempt.ok) {
        this.log(`成功安装${spec.label}: ${extName}`)
        return { ok: true, message: `成功安装${spec.label}: ${extName}` }
      }
      // 最终失败：清理本次残留（镜像切换重试前已清一次；未切换或重试再失败在这里兜底），
      // 否则半成品目录会让下次安装永远撞"已存在"
      if (existsSync(targetPath)) {
        removeTree(targetPath, true)
      }
      return { ok: false, message: attempt.message }
    } catch (err) {
      const errorMsg = `安装${spec.label}失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      if (existsSync(targetPath)) {
        removeTree(targetPath, true)
      }
      return { ok: false, message: errorMsg }
    }
  }

  /**
   * 单次 git 克隆尝试（Phase 4 设计 §8.3：embedded → IsoGitOps 浅克隆 depth 1 +
   * singleBranch，spawn → git clone --depth 1 参数数组）。返回 networkish 供调用方
   * 判定是否值得走镜像兜底重试——"目录已存在/产物无效"之类的本地失败不应触发换源。
   */
  private async attemptClone(
    repoUrl: string,
    targetPath: string,
    verify: (path: string) => CloneVerification,
    signal?: AbortSignal,
  ): Promise<CloneVerification> {
    if (this.getEnvMode() === 'embedded') {
      const isoResult = await this.isoGitCloneDepth(repoUrl, targetPath, 1)
      if (isoResult.ok) return verify(targetPath)
      const isoError = isoResult.message.trim() || '未知错误'
      return {
        ok: false,
        networkish: isNetworkFailureText(isoError),
        message: `Git 克隆失败: ${isoError}`,
      }
    }
    // DEVIATION: 任务规格要求 --depth 1 浅克隆（Python 无）
    const result = await this.gitRunner(
      ['clone', '--depth', '1', '--', repoUrl, targetPath],
      this.baseDir,
      signal,
    )
    if (result.exitCode === 0) return verify(targetPath)
    const errorMsg = result.stderr.trim() || '未知错误'
    return {
      ok: false,
      networkish: isNetworkFailureText(errorMsg),
      message: `Git 克隆失败: ${errorMsg}`,
    }
  }

  /** 克隆产物校验：非有效落点形态 → 清理目录并报错（两路径语义一致） */
  private verifyCloned(targetPath: string, spec: InstallTargetSpec): CloneVerification {
    if (spec.validateInstalled(targetPath)) return { ok: true }
    removeTree(targetPath, true)
    return {
      ok: false,
      networkish: false,
      message: spec.invalidGitMessage,
    }
  }

  /** ← install_from_zip 内部的文件名提取（纯函数便于测试） */
  extractNameFromZipFilename(zipPath: string): string {
    // ← os.path.splitext(basename)[0]：仅去掉最后一个扩展名
    const base = basename(zipPath)
    const dot = base.lastIndexOf('.')
    const noExt = dot > 0 ? base.slice(0, dot) : base
    // 移除常见的后缀（-main/_master/-latest，大小写不敏感）
    return noExt.replace(/[-_](main|master|latest)$/i, '')
  }

  /** ZIP 魔数检查（← zipfile.is_zipfile 的轻量等价） */
  isZipFile(zipPath: string): boolean {
    try {
      if (isDirSync(zipPath) || !existsSync(zipPath)) return false
      const buf = readFileSync(zipPath)
      // PK\x03\x04（本地文件头）或 PK\x05\x06（空归档 EOCD）或 PK\x07\x08（跨卷）
      if (
        buf.length >= 4 &&
        buf[0] === 0x50 &&
        buf[1] === 0x4b &&
        ((buf[2] === 0x03 && buf[3] === 0x04) ||
          (buf[2] === 0x05 && buf[3] === 0x06) ||
          (buf[2] === 0x07 && buf[3] === 0x08))
      ) {
        return true
      }
      // 自解压档案：EOCD 可能不在开头，扫描尾部签名
      return lastIndexOfSignature(buf, [0x50, 0x4b, 0x05, 0x06]) !== -1
    } catch {
      return false
    }
  }

  /** ← install_from_zip（fflate 解压 + Zip-Slip 遏制） */
  installFromZip(
    zipPath: string,
    extType: ExtensionType,
    customName?: string,
    signal?: AbortSignal,
  ): BoolMessage {
    return this.installZipInto(zipPath, this.clientInstallTarget(extType), customName, signal)
  }

  /** 从 ZIP 安装服务端插件（SillyTavern/plugins） */
  installServerPluginFromZip(
    zipPath: string,
    customName?: string,
    signal?: AbortSignal,
  ): BoolMessage {
    return this.installZipInto(zipPath, this.serverInstallTarget(), customName, signal)
  }

  /** ZIP 安装管线（客户端扩展/服务端插件共用；spec 决定落点、名称规则与有效性判定） */
  private installZipInto(
    zipPath: string,
    spec: InstallTargetSpec,
    customName?: string,
    signal?: AbortSignal,
  ): BoolMessage {
    if (!existsSync(zipPath)) {
      return { ok: false, message: `ZIP 文件不存在: ${zipPath}` }
    }
    if (!this.isZipFile(zipPath)) {
      return { ok: false, message: '无效的文件格式，请选择 ZIP 文件' }
    }

    this.ensureDirExists(spec.targetDir)

    let extName = customName ? customName : this.extractNameFromZipFilename(zipPath)

    let targetPath: string
    try {
      extName = spec.validateName(extName)
      targetPath = spec.safePath(extName)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    if (existsSync(targetPath)) {
      return { ok: false, message: `${spec.label}已存在: ${extName}` }
    }

    let tempDir: string | null = null
    try {
      this.log(`正在从 ZIP 安装${spec.label}: ${extName}`)

      // 创建临时目录解压
      tempDir = mkdtempSync(join(tmpdir(), 'stlext'))
      const buffer = readFileSync(zipPath)
      const entries = unzipSync(buffer)

      // 解压 ZIP（Zip Slip 防护：逐 entry realpath 遏制）
      const realTemp = realpathBestEffort(tempDir)
      for (const [member, data] of Object.entries(entries)) {
        if (signal?.aborted) throw new Error('安装已取消')
        const memberPath = realpathBestEffort(resolve(tempDir, member))
        if (!isPathUnder(realTemp, memberPath) && memberPath !== realTemp) {
          throw new Error(`ZIP 包含不安全的路径: ${member}`)
        }
        if (member.endsWith('/')) continue // 目录 entry
        mkdirSync(dirname(memberPath), { recursive: true })
        writeFileSync(memberPath, data)
      }

      // 检查解压后的结构
      const extractedItems = readdirSync(tempDir)

      // 如果解压后只有一个目录，且用户没有指定自定义名称，使用该目录名
      let sourcePath = tempDir
      const onlyItem = extractedItems.length === 1 ? extractedItems[0] : undefined
      if (onlyItem !== undefined && isDirSync(join(tempDir, onlyItem))) {
        sourcePath = join(tempDir, onlyItem)
        if (!customName) {
          extName = spec.validateName(onlyItem)
          targetPath = spec.safePath(extName)
          if (existsSync(targetPath)) {
            return { ok: false, message: `${spec.label}已存在: ${extName}` }
          }
        }
      }

      // 检查是否是有效的落点形态
      if (spec.validateInstalled(sourcePath)) {
        moveTree(sourcePath, targetPath)
        this.log(`成功安装${spec.label}: ${extName}`)
        return { ok: true, message: `成功安装${spec.label}: ${extName}` }
      }
      return {
        ok: false,
        message: spec.invalidZipMessage,
      }
    } catch (err) {
      const errorMsg = `安装${spec.label}失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      // 清理可能残留的文件
      if (existsSync(targetPath)) {
        removeTree(targetPath, true)
      }
      return { ok: false, message: errorMsg }
    } finally {
      if (tempDir) {
        try {
          removeTree(tempDir, true)
        } catch {
          // 临时目录清理失败不影响结果
        }
      }
    }
  }

  /** ← duplicate_extension */
  duplicateExtension(
    ext: ExtensionInfo,
    targetType: ExtensionType,
    newName?: string,
  ): BoolMessage {
    try {
      this.validateManagedExtension(ext)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    const targetDir = this.extPathOf(targetType)
    this.ensureDirExists(targetDir)

    // 确定新名称（Python 先 safe path 再 validate，顺序保留）
    let targetName = newName ?? ext.name
    let targetPath: string
    try {
      targetPath = safeExtensionPath(targetDir, targetName)
      targetName = validateExtensionName(targetName)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    if (existsSync(targetPath)) {
      return { ok: false, message: `目标位置已存在同名扩展: ${targetName}` }
    }

    try {
      cpSync(ext.path, targetPath, { recursive: true })
      const typeName = targetType === 'global' ? '全局' : '用户'
      this.log(`已复制扩展 ${ext.name} 到${typeName}插件目录`)
      return { ok: true, message: `成功复制扩展到${typeName}插件目录` }
    } catch (err) {
      const errorMsg = `复制扩展失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }

  /** ← rename_extension */
  renameExtension(ext: ExtensionInfo, newName: string): BoolMessage {
    if (!newName || newName.trim() === '') {
      return { ok: false, message: '新名称不能为空' }
    }
    newName = newName.trim()

    try {
      this.validateManagedExtension(ext)
      newName = validateExtensionName(newName)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }

    if (newName === ext.name) {
      return { ok: false, message: '新名称与原名称相同' }
    }

    const targetDir = this.extPathOf(ext.extType)
    const targetPath = safeExtensionPath(targetDir, newName)

    if (existsSync(targetPath)) {
      return { ok: false, message: `已存在同名扩展: ${newName}` }
    }

    try {
      moveTree(ext.path, targetPath)
      this.log(`已将扩展 ${ext.name} 重命名为 ${newName}`)
      return { ok: true, message: `成功重命名扩展为: ${newName}` }
    } catch (err) {
      const errorMsg = `重命名扩展失败: ${err instanceof Error ? err.message : String(err)}`
      logError(`[extensions] ${errorMsg}`)
      return { ok: false, message: errorMsg }
    }
  }
}

// ---------------------------------------------------------------------------
// 共享小工具
// ---------------------------------------------------------------------------

/** 在缓冲区尾部搜索 4 字节签名（EOCD），返回偏移或 -1 */
export function lastIndexOfSignature(buf: Uint8Array, sig: number[]): number {
  outer: for (let i = buf.length - 4; i >= 0; i--) {
    for (let j = 0; j < sig.length; j++) {
      if (buf[i + j] !== sig[j]) continue outer
    }
    return i
  }
  return -1
}

let managerInstance: ExtensionManager | null = null

/** ← get_extension_manager（单例；JS 单线程免锁）。晚到的 log 选项更新到现有实例 */
export function getExtensionManager(options?: ExtensionManagerOptions): ExtensionManager {
  if (!managerInstance) {
    managerInstance = new ExtensionManager(options)
  } else if (options?.log) {
    managerInstance.setLogFn(options.log)
  }
  return managerInstance
}

/** 仅供测试重置单例 */
export function __resetExtensionManagerForTests(): void {
  managerInstance = null
}
