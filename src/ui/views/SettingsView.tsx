/**
 * 设置视图（设计 §4.5 单滚动长表单 → 2026-09-20 改分 tab）：
 * DEVIATION: 设计文档 §4.5 曾声明"6 section 规模下单滚动（折叠面板负收益）"；
 * 现按用户要求分三个 tab，tab 内仍为 section 标题 + 列布局，单 tab 长度可控。
 * 布局为"固定头 + 内容滚动"自管形态（PageScaffold + scrollKey 重挂，O11 回写）：
 * 标题 + tab 栏固定不动，仅 tab 内容区 SmartScrollArea 智能滚动（切 tab 重挂
 * 回到顶部）。tab 分组按"配置写到哪"切分：
 * - 环境：Git/Node 运行环境切换 + GitHub 镜像 + 环境工具（env_mode 三态下拉与体检按钮联动，
 *   必须同页；镜像与 patchgit 同属 gitconfig 镜像链路，2026-09-20 自启动器页移入）
 * - 酒馆设置：写 SillyTavern config.yaml 与启动命令的项（启动参数/网络/酒馆更新）
 * - 启动器设置：启动器自身行为与外观（更新检查/自启/动效/终端字体）
 * tray 开关按 D1 移除；autostart 描述改为 D1 新语义。
 * 开关行：高 40（有描述 48），标签 13/500 + 描述 12px muted。
 * 语义 1:1 对齐 Flet 版 handler（listen/hostWhitelist/unified 白名单联动、端口校验、参数校验）。
 */
import { useState } from 'react'
import type { ReactElement } from 'react'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EnvMode } from '../../services/configStore'
import { checkEnv, resolvePortableEnv, probeSystemGit, probeSystemNode } from '../../services/env'
import type { GitProbe, NodeProbe } from '../../services/env'
import { embeddedRuntimeVersion } from '../../services/embeddedRuntime'
import { validateCustomArgs } from '../../services/processManager'
import { launchCommandLine } from '../../services/platform'
import { getStConfig, useSettings, TERMINAL_FONT_SIZE_PRESETS, validateTerminalFontFamily } from '../../stores/settings'
import { DEFAULT_PRIVATE_ADDRESS_RANGES } from '../../services/stConfig'
import { isValidMirrorHost } from '../../services/mirrors'
import { useTerminalLogs } from '../../stores/terminalLogs'
import { uiStateActions } from '../../stores/uiState'
import { useThemeContext } from '../theme'
import { applyTrayEnabled } from '../trayBridge'
import { THEME_ACCENTS, type ThemeAccentId } from '../../theme'
import { Button } from '../components/Button'
import { Card, SectionTitle } from '../components/Card'
import { FieldHint } from '../components/FieldHint'
import { Input } from '../components/Input'
import { PageHeader } from '../components/PageHeader'
import { PageScaffold } from '../components/PageScaffold'
import { Select } from '../components/Select'
import { SwitchRow } from '../components/Switch'
import { TabItem } from '../components/TabItem'

type SettingsTabId = 'env' | 'st' | 'launcher'

const TEXTS = {
  title: '设置',
  subtitle: '启动器与 SillyTavern 配置',
  // 分 tab
  tabEnv: '环境',
  tabSt: '酒馆设置',
  tabLauncher: '启动器设置',
  // 环境页
  sectionEnvSwitch: '运行环境',
  envModeLabel: '环境模式',
  envModeEmbeddedHint: '当前为实验性内置运行时，兼容性问题请切换环境模式',
  patchgit: '启用修改Git配置文件',
  patchgitDesc: '开启后修改系统环境的Git配置文件（镜像源改写）',
  mirrorLabel: 'GitHub 镜像',
  mirrorSettings: '镜像源设置',
  sectionTools: '环境工具',
  checkEnv: '检查内置环境',
  checkEnvEmbedded: '检查内置运行时',
  startCmd: '启动命令行',
  // 酒馆设置页
  sectionLaunchArgs: '启动参数',
  useOptimizeArgs: '使用优化参数',
  useOptimizeArgsDesc: '开启后将在启动命令中添加 --max-old-space-size=4096 参数（在自定义启动参数前）',
  useOptimizeArgsEmbeddedHint: '内置运行时（Bun）不支持该参数，将忽略',
  customArgsLabel: '自定义启动参数',
  customArgsHint: '在此输入自定义启动参数，将添加到启动命令中，如果你不清楚，请留空！',
  customArgsDesc: '自定义启动参数将添加到启动命令末尾',
  save: '保存',
  sectionNetwork: '网络',
  listen: '启用局域网访问',
  listenDesc: '开启后允许局域网设备访问，并自动启用私有地址请求保护',
  editIpWhitelist: '编辑网络白名单',
  privateFilter: '私网请求过滤 (SSRF 防护)',
  privateFilterDesc: '阻止酒馆向局域网/内网地址发起请求，防范 SSRF 攻击；开启局域网访问时建议保持开启',
  editPrivateRanges: '编辑放行网段',
  privateFilterOn: '私网请求过滤已开启，重启酒馆后生效',
  privateFilterOff: '私网请求过滤已关闭，重启酒馆后生效',
  privateFilterFail: '私网请求过滤设置失败，请检查 SillyTavern/config.yaml 写入权限',
  autoProxy: '自动设置请求代理',
  autoProxyDesc: '开启后酒馆的请求会走启动器自动识别的系统代理',
  portLabel: '监听端口',
  portHint: '默认端口: 8000',
  portDesc: '监听端口一般情况下不需要修改，请勿乱动',
  proxyUrlLabel: '代理URL',
  proxyUrlHint: '有效的代理URL，支持http, https, socks, socks5, socks4, pac',
  hostWhitelist: '启用主机白名单',
  hostWhitelistDesc: '启用主机白名单后，仅允许白名单中的主机访问 SillyTavern。建议开启以增强安全性',
  editHostWhitelist: '编辑白名单',
  unifiedWhitelist: '使用同一白名单',
  unifiedWhitelistDesc: '开启后，IP 白名单和主机白名单将使用相同内容，修改其中一个会自动同步到另一个',
  // 扩展更新（config.yaml 托管键）
  sectionExtensions: '扩展更新',
  extensionsAutoUpdate: '自动更新扩展',
  extensionsAutoUpdateDesc: '开启后，酒馆版本更新时会自动更新全局/用户扩展；关闭后可在扩展管理中手动更新',
  serverPluginsAutoUpdate: '自动更新服务端插件',
  serverPluginsAutoUpdateDesc: '开启后，酒馆启动时会尝试自动更新 plugins/ 下的服务端插件；仅在启用服务端插件时生效',
  extensionsAutoUpdateFail: '扩展自动更新设置保存失败，请检查 SillyTavern/config.yaml 写入权限',
  serverPluginsAutoUpdateFail: '服务端插件自动更新设置保存失败，请检查 SillyTavern/config.yaml 写入权限',
  // 更新（酒馆 tab：酒馆更新检查；启动器 tab：启动器更新检查）
  sectionUpdate: '更新',
  stcheckupdate: '自动检查酒馆更新',
  stcheckupdateDesc: '开启后在每次启动酒馆时先检查更新再启动酒馆',
  stAskBeforeUpdate: '检测到更新时先询问',
  stAskBeforeUpdateDesc: '开启后启动酒馆检测到新版本时先弹窗确认，由你选择更新或跳过；关闭则自动更新后再启动（静默启动时不询问，保持自动更新）',
  // 启动器设置页
  checkupdate: '自动检查启动器更新',
  checkupdateDesc: '开启后在每次启动启动器时会自动检查更新并提示(启动器并不会自动安装更新，请手动下载并更新)',
  sectionLauncher: '启动器',
  autostart: '启用自动启动',
  autostartDesc: '启动启动器后自动启动酒馆（主窗口正常显示）',
  autostartHidden: '自动启动时隐藏窗口',
  autostartHiddenDesc: '静默启动：主窗口隐藏到托盘、从托盘菜单唤回（需先启用自动启动与系统托盘）',
  tray: '启用系统托盘',
  trayDesc: '关闭按钮将隐藏窗口到托盘、酒馆保持运行；从托盘菜单唤回或退出',
  reduceMotion: '减少动效',
  reduceMotionDesc: '关闭界面过渡动画与状态动效（性能受限设备建议开启）',
  reduceMotionOsGate: '系统动画已关闭（辅助功能），动效当前跟随系统关闭；本开关只保存应用内偏好',
  sectionAppearance: '外观',
  accentLabel: '主题色',
  accentHintPrefix: '当前',
  sectionTerminal: '终端',
  terminalFontSizeLabel: '终端字体大小',
  terminalFontSizeHint: '调整终端日志文本大小，立即生效',
  terminalFontFamilyLabel: '终端字体',
  terminalFontFamilyHint: '终端日志使用的等宽字体；未安装的字体将回退系统默认，含中文的日志建议选择带中文字形的字体（如更纱黑体）',
  terminalFontCustomLabel: '自定义字体名',
  terminalFontCustomHint: '输入系统已安装的字体名称，如 JetBrains Mono',
  terminalFontCustomDesc: '保存后立即生效；字体名需与系统安装名称完全一致',
  terminalPreviewLabel: '预览',
  fontErrorTitle: '字体设置失败',
  // 消息
  portErrorTitle: '端口错误',
  portRangeError: '端口号必须在1-65535之间',
  portInvalidError: '请输入有效的端口号',
  argsErrorTitle: '参数验证失败',
  savedToast: '配置文件已保存',
  listenSaveFail: '局域网访问设置保存失败，请检查 SillyTavern/config.yaml 写入权限',
  hostWhitelistSaveFail: '主机白名单保存失败，请检查 SillyTavern/config.yaml 写入权限',
  unifiedWhitelistSaveFail: '统一白名单保存失败，请检查 SillyTavern/config.yaml 写入权限',
  hostWhitelistOn: '主机白名单已开启',
  hostWhitelistOff: '主机白名单已关闭',
  unifiedOn: '已启用统一白名单，IP 白名单已同步到主机白名单',
  unifiedOff: '已关闭统一白名单',
  cmdStarted: '命令行窗口已启动',
  cmdStartFailTitle: '启动失败',
  cmdStartFailMsg: '启动命令行失败',
} as const

/** tab 顺序即默认关注顺序：环境 → 酒馆 → 启动器（默认激活第一项） */
const SETTINGS_TABS: Array<{ id: SettingsTabId; label: string }> = [
  { id: 'env', label: TEXTS.tabEnv },
  { id: 'st', label: TEXTS.tabSt },
  { id: 'launcher', label: TEXTS.tabLauncher },
]

/** 顶层二选一（加速侧的站点选择与测速在「镜像源设置」对话框内） */
const MIRROR_MODE_ITEMS = [
  { value: 'official', label: '官方源 (github.com)' },
  { value: 'mirror', label: '加速镜像' },
]

/**
 * 镜像状态行文案：当前生效镜像 + 实测延迟 + 选优方式。
 * 未选定（已开加速但自动选优没跑成功/没跑过）要明说，不能让用户以为已在加速。
 * 注意：文案不得包含下拉项的完整标签（「加速镜像」/「官方源 (github.com)」）——
 * E2E 的 getByText 是子串匹配，撞词会点到错误节点。
 */
function mirrorStatusText(settings: ReturnType<typeof useSettings.getState>): string {
  if (!settings.mirrorEnabled) return '当前直连 github.com，不经过镜像加速'
  const host = settings.mirrorHost
  if (!isValidMirrorHost(host)) {
    return '镜像加速已开启但尚未选定站点：请在「镜像源设置」中测速或手动选择，未选定期间按官方源访问'
  }
  const latency: number | undefined = settings.mirrorSpeedtest.results[host]
  const latencyText = latency === undefined ? '' : ` · ${latency} ms`
  const modeText = settings.mirrorAuto ? '自动测速选优' : '手动指定'
  return `当前镜像：${host}${latencyText}（${modeText}）`
}

/** 环境模式下拉三选一（设计 §5.1 / D1：use_sys_env 开关的三态化后继；
 *  value 即 config 的 env_mode 键值） */
const ENV_MODE_ITEMS = [
  { value: 'portable', label: '内置懒人包环境（env/）' },
  { value: 'system', label: '系统环境（Git + Node.js）' },
  { value: 'embedded', label: '启动器内置运行时（实验性）' },
]

/** 终端字体下拉精选（value 即写入 config 的字体族名；'' = 跟随主题默认 Consolas）。
 *  自定义名不在列表时 Select 触发器直接显示原始字符串（原语 labels.get 兜底）。 */
const TERMINAL_FONT_ITEMS = [
  { value: '', label: '默认 (Consolas)' },
  { value: 'Cascadia Mono', label: 'Cascadia Mono（Windows 11 内置）' },
  { value: 'Cascadia Code', label: 'Cascadia Code（Windows 11 内置）' },
  { value: 'Courier New', label: 'Courier New（Windows 经典）' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono（需自行安装）' },
  { value: 'Fira Code', label: 'Fira Code（需自行安装）' },
  { value: 'Sarasa Mono SC', label: '更纱黑体 Sarasa Mono SC（中文友好，需自行安装）' },
]

const TERMINAL_FONT_SIZE_ITEMS = TERMINAL_FONT_SIZE_PRESETS.map((n) => ({
  value: String(n),
  label: `${n} px`,
}))

/** 预览样张：ASCII + 中文 + 符号各占一角，验证字体回退与字号观感 */
const TERMINAL_FONT_PREVIEW_TEXT = 'Aa01 中文示例 [OK] SillyTavern ✓'

export function SettingsView() {
  const { t, mode, accent, setAccent, setMotionEnabled, motionEnabled, motionConfigEnabled } = useThemeContext()
  const settings = useSettings()
  const [activeTab, setActiveTab] = useState<SettingsTabId>('env')
  const [portDraft, setPortDraft] = useState(String(settings.stPort))
  const [proxyDraft, setProxyDraft] = useState(settings.proxyUrl)
  const [argsDraft, setArgsDraft] = useState(settings.customArgs)
  const [fontDraft, setFontDraft] = useState(settings.terminalFontFamily)

  const st = getStConfig()

  /** 开关行：高 40（无描述）/48（有描述），标签左 Switch 右（共享 SwitchRow，常规档）；
   *  disabled：前置条件未满足的开关（静默启动依赖自动启动+托盘） */
  const switchRow = (
    key: string,
    label: string,
    desc: string | undefined,
    on: boolean,
    onChange: (v: boolean) => void,
    disabled = false,
  ): ReactElement => (
    <SwitchRow
      key={key}
      label={label}
      desc={desc}
      on={on}
      onChange={onChange}
      testId={`setting-${key}`}
      disabled={disabled}
    />
  )

  /** ← listen_changed：开启时创建白名单；创建或落盘失败回滚内存字段 + 错误 toast */
  const handleListen = (v: boolean): void => {
    // createWhitelist 会顺带改私网过滤/白名单/放行段，失败时一并回滚
    const prevListen = st.listen
    const prevPrivateEnabled = st.privateAddressWhitelistEnabled
    const prevWhitelistIps = [...st.whitelistIps]
    const prevAllowedRanges = [...st.privateAddressAllowedRanges]
    st.listen = v
    if (v) {
      void st.createWhitelist().then((ok) => {
        // createWhitelist 无变更时不落盘，listen 仍须单独保存，故两条结果都要检查
        if (!ok || !st.save()) {
          st.listen = prevListen
          st.privateAddressWhitelistEnabled = prevPrivateEnabled
          st.whitelistIps = prevWhitelistIps
          st.privateAddressAllowedRanges = prevAllowedRanges
          settings.reload()
          uiStateActions.pushToast('error', TEXTS.listenSaveFail)
          return
        }
        uiStateActions.pushToast('success', TEXTS.savedToast)
        settings.reload()
      })
      return
    }
    if (!st.save()) {
      st.listen = prevListen
      settings.reload()
      uiStateActions.pushToast('error', TEXTS.listenSaveFail)
      return
    }
    uiStateActions.pushToast('success', TEXTS.savedToast)
    settings.reload()
  }

  /** 私网请求过滤开关：开启时补回环放行段（对齐 createWhitelist 最小权限默认），失败不谎报 */
  const handlePrivateFilter = (v: boolean): void => {
    st.privateAddressWhitelistEnabled = v
    if (v) st.ensureLoopbackRanges()
    if (st.save()) {
      uiStateActions.pushToast('success', v ? TEXTS.privateFilterOn : TEXTS.privateFilterOff)
    } else {
      uiStateActions.pushToast('error', TEXTS.privateFilterFail)
    }
    settings.reload()
  }

  /** 客户端扩展自动更新：config.yaml 落盘，失败回滚（setter 内）且不谎报成功 */
  const handleExtensionsAutoUpdate = (v: boolean): void => {
    if (!st.setExtensionsAutoUpdate(v)) {
      settings.reload()
      uiStateActions.pushToast('error', TEXTS.extensionsAutoUpdateFail)
      return
    }
    uiStateActions.pushToast(
      'success',
      `${TEXTS.extensionsAutoUpdate}已${v ? '开启' : '关闭'}（重启酒馆后生效）`,
    )
    settings.reload()
  }

  /** 服务端插件自动更新：config.yaml 落盘，失败回滚（setter 内）且不谎报成功 */
  const handleServerPluginsAutoUpdate = (v: boolean): void => {
    if (!st.setServerPluginsAutoUpdate(v)) {
      settings.reload()
      uiStateActions.pushToast('error', TEXTS.serverPluginsAutoUpdateFail)
      return
    }
    uiStateActions.pushToast(
      'success',
      `${TEXTS.serverPluginsAutoUpdate}已${v ? '开启' : '关闭'}（重启酒馆后生效）`,
    )
    settings.reload()
  }

  /** ← save_port：1-65535 校验 */
  const handleSavePort = (): void => {
    const portNum = Number(portDraft)
    if (!Number.isFinite(portNum) || !/^\d+$/.test(portDraft)) {
      uiStateActions.openDialog({ kind: 'error', title: TEXTS.portErrorTitle, message: TEXTS.portInvalidError })
      return
    }
    if (portNum < 1 || portNum > 65535) {
      uiStateActions.openDialog({ kind: 'error', title: TEXTS.portErrorTitle, message: TEXTS.portRangeError })
      return
    }
    settings.saveStPort(portNum)
  }

  /** ← save_custom_args：先安全校验再保存 */
  const handleSaveArgs = (): void => {
    const validation = validateCustomArgs(argsDraft)
    if (!validation.ok) {
      uiStateActions.openDialog({ kind: 'error', title: TEXTS.argsErrorTitle, message: validation.message })
      return
    }
    settings.saveCustomArgs(argsDraft)
  }

  /** 自定义终端字体名：先校验（非空/长度）再走 update 落盘 */
  const handleSaveFontFamily = (): void => {
    const validation = validateTerminalFontFamily(fontDraft)
    if (!validation.ok) {
      uiStateActions.openDialog({ kind: 'error', title: TEXTS.fontErrorTitle, message: validation.message })
      return
    }
    settings.update({ terminalFontFamily: validation.value })
    setFontDraft(validation.value)
  }

/**
 * 系统模式探测失败后的引导（2026-10-05）：
 * - env/ 已有完整内置环境（exe 级判定，防半截 env 骗过只查目录的 checkEnv）→
 *   提示可切换（重复下载属无效供给）；
 * - 否则弹「安装内置运行环境」对话框：下载 Git/Node 到 env/，成功后自动切 portable。
 */
function offerEnvInstall(git: GitProbe, node: NodeProbe): void {
  const paths = resolvePortableEnv(join(process.cwd(), 'env'))
  const portableReady =
    checkEnv(paths) && existsSync(paths.gitExe) && existsSync(paths.nodeExe) && existsSync(paths.npmCmd)
  if (portableReady) {
    uiStateActions.pushToast(
      'warning',
      '系统环境检查未通过，但内置 env/ 环境可用，可切换到「内置懒人包环境（env/）」',
    )
    return
  }
  uiStateActions.openDialog({
    kind: 'envInstall',
    gitMissing: !git.ok,
    gitMessage: git.message,
    nodeMissing: !node.ok,
    nodeMessage: node.message,
  })
}

/** 环境模式切换（设计 §5.2 / D4）：切至 embedded 先弹兼容性风险确认——
 *  确认才落盘；取消不动 settings，Select 由 settings 状态驱动自动回显原值。
 *  切至 system 即探测：缺 Git/Node 引导下载到 env/（2026-10-05） */
const handleEnvModeChange = (v: string): void => {
  if (v === 'embedded' && settings.envMode !== 'embedded') {
    uiStateActions.openDialog({
      kind: 'envModeEmbeddedConfirm',
      onConfirm: () => settings.update({ envMode: 'embedded' }),
    })
    return
  }
  settings.update({ envMode: v as EnvMode })
  if (v === 'system') {
    const git = probeSystemGit()
    const node = probeSystemNode()
    if (!git.ok || !node.ok) offerEnvInstall(git, node)
  }
}

  /** ← in_env_check / sys_env_check：内置环境体检；system 模式改走系统探测；
   *  embedded 分支（设计 §5.4）：exe 自身即运行时，恒通过——仅报就绪，不做探测；
   *  system 缺 Git/Node 时不再只报错 toast，改弹安装引导对话框（2026-10-05） */
  const handleCheckEnv = (): void => {
    if (settings.envMode === 'system') {
      const git = probeSystemGit()
      const node = probeSystemNode()
      if (git.ok && node.ok) {
        uiStateActions.pushToast('success', `系统环境检查通过 Git：${git.gitDir} NodeJS：${node.nodeDir}`)
      } else {
        offerEnvInstall(git, node)
      }
      return
    }
    if (settings.envMode === 'embedded') {
      // 版本经 embeddedRuntimeVersion()：Node 测试宿主下 typeof 守卫兜底，不炸
      uiStateActions.pushToast('success', `启动器内置运行时就绪（Bun ${embeddedRuntimeVersion()} · isomorphic-git）`)
      return
    }
    const paths = resolvePortableEnv(join(process.cwd(), 'env'))
    const result = checkEnv(paths)
    if (result === true) {
      uiStateActions.pushToast('success', `环境检查通过 Git：${paths.gitExe} NodeJS：${paths.nodeExe}`)
    } else {
      uiStateActions.pushToast('error', result)
    }
  }

  /** ← start_cmd：启动带便携 env PATH 的命令行；embedded 无 PATH 前置（§5.5） */
  const handleStartCmd = (): void => {
    const prependDirs: string[] = []
    if (settings.envMode === 'embedded') {
      // embedded：exe 自身即运行时（Git 在进程内、无独立工具目录），无 PATH 可前置，
      // 保留入口启动普通命令行（设计 §5.5）
    } else if (settings.envMode !== 'system') {
      const paths = resolvePortableEnv(join(process.cwd(), 'env'))
      prependDirs.push(dirname(paths.nodeExe), paths.gitDir)
    } else {
      const git = probeSystemGit()
      const node = probeSystemNode()
      if (git.gitDir) prependDirs.push(git.gitDir)
      if (node.nodeDir) prependDirs.push(node.nodeDir)
    }
    const ok = launchCommandLine(prependDirs)
    if (ok) {
      useTerminalLogs.getState().appendLine(TEXTS.cmdStarted)
      uiStateActions.pushToast('success', TEXTS.cmdStarted)
    } else {
      useTerminalLogs.getState().appendLine(`${TEXTS.cmdStartFailMsg}`)
      uiStateActions.openDialog({ kind: 'error', title: TEXTS.cmdStartFailTitle, message: TEXTS.cmdStartFailMsg })
    }
  }

  return (
    <PageScaffold
      scrollKey={activeTab}
      testId="settings-tab-scroll"
      header={
        <>
          <PageHeader title={TEXTS.title} subtitle={TEXTS.subtitle} />
          {/* tab 栏：底部 1px 分隔线由 PageScaffold 收口（激活下划线压线） */}
          <div style={{ display: 'flex', flexDirection: 'row', gap: 4 }}>
            {SETTINGS_TABS.map((tab) => (
              <TabItem
                key={tab.id}
                label={tab.label}
                active={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                testId={`settings-tab-${tab.id}`}
              />
            ))}
          </div>
        </>
      }>
      {/* 滚动区仅 tab 内容：scrollKey 按 tab 重挂 → 切 tab 回到顶部，亦避免残留
          越界偏移；SmartScrollArea 实测内容高度，装得下（环境 tab 常态）则滚轮无效 */}

      {/* ==================== 环境 tab（默认）==================== */}
      {activeTab === 'env' && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <Card>
            <SectionTitle title={TEXTS.sectionEnvSwitch} />
            {/* 环境模式下拉三选一（D1/D4）：切 embedded 经 handleEnvModeChange 弹风险确认 */}
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, flexShrink: 0 }}>
                {TEXTS.envModeLabel}
              </text>
              <Select
                items={ENV_MODE_ITEMS}
                value={settings.envMode}
                onValueChange={handleEnvModeChange}
                width={260}
                testId="setting-env-mode"
              />
            </div>
            {/* embedded 激活期间常驻警示（D4：warning 色 FieldHint 覆盖默认 muted） */}
            {settings.envMode === 'embedded' && (
              <FieldHint style={{ color: t.status.warning, marginTop: 4 }} testId="setting-env-mode-warning">
                {TEXTS.envModeEmbeddedHint}
              </FieldHint>
            )}
            {/* patchgit 只影响系统 git 的 gitconfig 改写（D4：仅 system 模式渲染） */}
            {settings.envMode === 'system' &&
              switchRow('patchgit', TEXTS.patchgit, TEXTS.patchgitDesc, settings.patchgit, (v) => settings.update({ patchgit: v }))}
            {/* 镜像行紧随 patchgit：两者同属 gitconfig 镜像链路（2026-09-20 自启动器页移入）
                2026-09-21 镜像增强：顶层只做「官方源 / 加速镜像」二选一，具体站点与测速
                收进「镜像源设置」对话框（不再把站名铺在设置页） */}
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, flexShrink: 0 }}>
                {TEXTS.mirrorLabel}
              </text>
              <Select
                items={MIRROR_MODE_ITEMS}
                value={settings.mirrorEnabled ? 'mirror' : 'official'}
                onValueChange={(v) => void settings.setMirrorMode(v === 'mirror' ? 'mirror' : 'official')}
                width={200}
                testId="setting-mirror"
              />
              <Button
                variant="default"
                icon="settings"
                onClick={() => uiStateActions.openDialog({ kind: 'mirrorSettings' })}
                testId="setting-mirror-open">
                {TEXTS.mirrorSettings}
              </Button>
            </div>
            <FieldHint style={{ marginTop: 4 }} testId="setting-mirror-status">
              {mirrorStatusText(settings)}
            </FieldHint>
          </Card>
          <Card>
            <SectionTitle title={TEXTS.sectionTools} />
            <div style={{ display: 'flex', flexDirection: 'row', gap: 8 }}>
              <Button variant="default" icon="settings" onClick={handleCheckEnv} testId="setting-check-env">
                {envCheckLabel(settings.envMode)}
              </Button>
              <Button variant="default" icon="terminal" onClick={handleStartCmd} testId="setting-start-cmd">
                {TEXTS.startCmd}
              </Button>
            </div>
          </Card>
        </div>
      )}

      {/* ==================== 酒馆设置 tab ==================== */}
      {activeTab === 'st' && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {/* 启动参数 */}
          <Card>
            <SectionTitle title={TEXTS.sectionLaunchArgs} />
            {switchRow('use_optimize_args', TEXTS.useOptimizeArgs, TEXTS.useOptimizeArgsDesc, settings.useOptimizeArgs, (v) => settings.update({ useOptimizeArgs: v }))}
            {/* D7：--max-old-space-size 是 V8 旗标，Bun（JavaScriptCore）下无意义；
                embedded 时追加 hint 标注将忽略（保存仍允许，Phase 2 启动侧落地忽略） */}
            {settings.envMode === 'embedded' && (
              <FieldHint style={{ marginTop: 4 }} testId="setting-optimize-args-embedded-hint">
                {TEXTS.useOptimizeArgsEmbeddedHint}
              </FieldHint>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans }}>
                {TEXTS.customArgsLabel}
              </text>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <div style={{ flexGrow: 1, minWidth: 0 }}>
                  <Input
                    value={argsDraft}
                    onChange={setArgsDraft}
                    placeholder={TEXTS.customArgsHint}
                    mono
                    testId="setting-custom-args"
                  />
                </div>
                <Button variant="primary" icon="save" onClick={handleSaveArgs} width={96} testId="setting-save-args">
                  {TEXTS.save}
                </Button>
              </div>
              <FieldHint>{TEXTS.customArgsDesc}</FieldHint>
            </div>
          </Card>

          {/* 网络 */}
          <Card>
            <SectionTitle title={TEXTS.sectionNetwork} />
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 40, gap: 12 }}>
              <div style={{ flexGrow: 1, minWidth: 0 }}>
                {switchRow('listen', TEXTS.listen, TEXTS.listenDesc, settings.listen, handleListen)}
              </div>
              <Button variant="quiet" icon="edit" onClick={() => uiStateActions.openDialog({ kind: 'ipWhitelist' })} testId="setting-edit-ip-whitelist">
                {TEXTS.editIpWhitelist}
              </Button>
            </div>
            {/* 私网请求过滤：listen 的自动联动项（存量配置由启动自愈兜底），行形态与 listen 一致 */}
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 40, gap: 12 }}>
              <div style={{ flexGrow: 1, minWidth: 0 }}>
                {switchRow('private_filter', TEXTS.privateFilter, TEXTS.privateFilterDesc, settings.privateAddressWhitelistEnabled, handlePrivateFilter)}
              </div>
              {/* 网段编辑已并入网络白名单合并对话框（2026-09-20），入口直达同一对话框 */}
              <Button variant="quiet" icon="edit" onClick={() => uiStateActions.openDialog({ kind: 'ipWhitelist' })} testId="setting-edit-private-ranges">
                {TEXTS.editPrivateRanges}
              </Button>
            </div>
            {switchRow('auto_proxy', TEXTS.autoProxy, TEXTS.autoProxyDesc, settings.autoProxy, (v) => settings.update({ autoProxy: v }))}
            {/* 标签行：Flet 版 TextField 自带 label=，移植 GPUIX（Input 仅 placeholder）时
                漏渲染——已存值时 placeholder 消失，端口/代理会退化成无标识裸输入框 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4, marginBottom: 8 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans }}>
                {TEXTS.portLabel}
              </text>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Input value={portDraft} onChange={setPortDraft} placeholder={TEXTS.portHint} mono width={96} testId="setting-port" />
                {/* Scarce Ember：网络卡的实色主操作仅保留端口保存，代理保存降级 default
                    （同屏多实色 ember 按钮稀释主操作引导，§C1 审计修法） */}
                <Button variant="primary" icon="save" onClick={handleSavePort} width={96} testId="setting-save-port">
                  {TEXTS.save}
                </Button>
              </div>
              <FieldHint>{TEXTS.portDesc}</FieldHint>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans }}>
                {TEXTS.proxyUrlLabel}
              </text>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <div style={{ flexGrow: 1, minWidth: 0 }}>
                  <Input
                    value={proxyDraft}
                    onChange={setProxyDraft}
                    placeholder={TEXTS.proxyUrlHint}
                    mono
                    testId="setting-proxy-url"
                  />
                </div>
                <Button
                  variant="default"
                  icon="save"
                  onClick={() => settings.saveProxyUrl(proxyDraft)}
                  width={96}
                  testId="setting-save-proxy"
                >
                  {TEXTS.save}
                </Button>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 40, gap: 12 }}>
              <div style={{ flexGrow: 1, minWidth: 0 }}>
                {switchRow('host_whitelist', TEXTS.hostWhitelist, TEXTS.hostWhitelistDesc, settings.hostWhitelistEnabled, (v) => {
                  const prev = st.hostWhitelistEnabled
                  st.hostWhitelistEnabled = v
                  if (!st.save()) {
                    st.hostWhitelistEnabled = prev
                    settings.reload()
                    uiStateActions.pushToast('error', TEXTS.hostWhitelistSaveFail)
                    return
                  }
                  uiStateActions.pushToast('success', v ? TEXTS.hostWhitelistOn : TEXTS.hostWhitelistOff)
                  settings.reload()
                })}
              </div>
              <Button variant="quiet" icon="edit" onClick={() => uiStateActions.openDialog({ kind: 'hostWhitelist' })} testId="setting-edit-host-whitelist">
                {TEXTS.editHostWhitelist}
              </Button>
            </div>
            {switchRow('unified_whitelist', TEXTS.unifiedWhitelist, TEXTS.unifiedWhitelistDesc, settings.unifiedWhitelist, (v) => {
              // syncWhitelists 会先改 hostWhitelistHosts 再落盘，失败时一并回滚
              const prevUnified = st.unifiedWhitelist
              const prevHosts = [...st.hostWhitelistHosts]
              st.unifiedWhitelist = v
              const saved = v ? st.syncWhitelists('ip') : st.save()
              if (!saved) {
                st.unifiedWhitelist = prevUnified
                st.hostWhitelistHosts = prevHosts
                settings.reload()
                uiStateActions.pushToast('error', TEXTS.unifiedWhitelistSaveFail)
                return
              }
              uiStateActions.pushToast('success', v ? TEXTS.unifiedOn : TEXTS.unifiedOff)
              settings.reload()
            })}
          </Card>

          {/* 扩展更新：两条 config.yaml 键均在酒馆启动时读取，改动重启后生效 */}
          <Card>
            <SectionTitle title={TEXTS.sectionExtensions} />
            {switchRow('extensions_auto_update', TEXTS.extensionsAutoUpdate, TEXTS.extensionsAutoUpdateDesc, settings.extensionsAutoUpdate, handleExtensionsAutoUpdate)}
            {switchRow('server_plugins_auto_update', TEXTS.serverPluginsAutoUpdate, TEXTS.serverPluginsAutoUpdateDesc, settings.serverPluginsAutoUpdate, handleServerPluginsAutoUpdate)}
          </Card>

          {/* 酒馆更新 */}
          <Card>
            <SectionTitle title={TEXTS.sectionUpdate} />
            {switchRow('stcheckupdate', TEXTS.stcheckupdate, TEXTS.stcheckupdateDesc, settings.stcheckupdate, (v) => settings.update({ stcheckupdate: v }))}
            {/* 询问模式依赖 stcheckupdate 先开（disabled 只挡 UI 误配；静默启动免询问见 stState） */}
            {switchRow(
              'st_ask_before_update',
              TEXTS.stAskBeforeUpdate,
              TEXTS.stAskBeforeUpdateDesc,
              settings.stAskBeforeUpdate,
              (v) => settings.update({ stAskBeforeUpdate: v }),
              !settings.stcheckupdate,
            )}
          </Card>
        </div>
      )}

      {/* ==================== 启动器设置 tab ==================== */}
      {activeTab === 'launcher' && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {/* 更新（镜像行已移入环境 tab 的运行环境区，此处仅启动器更新检查） */}
          <Card>
            <SectionTitle title={TEXTS.sectionUpdate} />
            {switchRow('checkupdate', TEXTS.checkupdate, TEXTS.checkupdateDesc, settings.checkupdate, (v) => settings.update({ checkupdate: v }))}
          </Card>

          {/* 启动器（tray 2026-09-22 恢复：开关即时挂/撤托盘，见 ui/trayBridge.ts） */}
          <Card>
            <SectionTitle title={TEXTS.sectionLauncher} />
            {switchRow('autostart', TEXTS.autostart, TEXTS.autostartDesc, settings.autostart, (v) => settings.update({ autostart: v }))}
            {switchRow(
              'autostart_hidden',
              TEXTS.autostartHidden,
              TEXTS.autostartHiddenDesc,
              settings.autostartHidden,
              (v) => settings.update({ autostartHidden: v }),
              // 静默启动依赖另两键（启动判定也三键齐查，disabled 只挡 UI 误配）
              !settings.autostart || !settings.tray,
            )}
            {switchRow('tray', TEXTS.tray, TEXTS.trayDesc, settings.tray, (v) => {
              // 关托盘时连带关静默启动：托盘是隐藏窗口的唯一唤回入口，留着
              // "静默开、托盘关"的组合会让下次启动与用户预期不符（启动判定
              // 会 fail-safe 不隐藏，但设置项亮着即是谎言）
              settings.update(v ? { tray: v } : { tray: v, autostartHidden: false })
              void applyTrayEnabled(v)
            })}
            {/* 开关绑 config 侧偏好（motionConfigEnabled）而非合流值：OS 关动画时
                合流值恒 false，绑它会出现"点了没反应"的死开关；OS 门控生效时
                换说明文案告知动效当前跟随系统关闭 */}
            {switchRow(
              'reduce_motion',
              TEXTS.reduceMotion,
              motionConfigEnabled && !motionEnabled ? TEXTS.reduceMotionOsGate : TEXTS.reduceMotionDesc,
              !motionConfigEnabled,
              (v) => setMotionEnabled(!v),
            )}
          </Card>

          {/* 外观（主题色预设：色板行，点击即存即生效；预览色取当前模式侧的 ember，
              激活项以 2px text.primary 描边标识——全部色板统一 2px 边宽避免选中态抖动） */}
          <Card>
            <SectionTitle title={TEXTS.sectionAppearance} />
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 40, gap: 12 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, flexShrink: 0 }}>
                {TEXTS.accentLabel}
              </text>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                {(Object.keys(THEME_ACCENTS) as ThemeAccentId[]).map((id) => {
                  const active = id === accent
                  return (
                    <div
                      key={id}
                      onClick={() => setAccent(id)}
                      role="radio"
                      aria-checked={active}
                      aria-label={THEME_ACCENTS[id].label}
                      testId={`setting-accent-${id}`}
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 10,
                        backgroundColor: THEME_ACCENTS[id][mode].ember,
                        borderWidth: 2,
                        borderColor: active ? t.text.primary : 'transparent',
                        cursor: 'pointer',
                        userSelect: 'none',
                      }}
                    />
                  )
                })}
              </div>
            </div>
            <FieldHint>{`${TEXTS.accentHintPrefix}：${THEME_ACCENTS[accent].label} · 切换后立即生效`}</FieldHint>
          </Card>

          {/* 终端（字号/字体族即时生效；自定义字体名走 Input+保存，同 customArgs 模式） */}
          <Card>
            <SectionTitle title={TEXTS.sectionTerminal} />
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, flexShrink: 0 }}>
                {TEXTS.terminalFontSizeLabel}
              </text>
              <Select
                items={TERMINAL_FONT_SIZE_ITEMS}
                value={String(settings.terminalFontSize)}
                onValueChange={(v) => settings.update({ terminalFontSize: Number(v) })}
                width={120}
                testId="setting-terminal-font-size"
              />
            </div>
            <FieldHint style={{ marginBottom: 12 }}>{TEXTS.terminalFontSizeHint}</FieldHint>
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, flexShrink: 0 }}>
                {TEXTS.terminalFontFamilyLabel}
              </text>
              <Select
                items={TERMINAL_FONT_ITEMS}
                value={settings.terminalFontFamily}
                onValueChange={(v) => {
                  settings.update({ terminalFontFamily: v })
                  setFontDraft(v)
                }}
                width={280}
                testId="setting-terminal-font-family"
              />
            </div>
            <FieldHint style={{ marginBottom: 12 }}>{TEXTS.terminalFontFamilyHint}</FieldHint>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 12 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans }}>
                {TEXTS.terminalFontCustomLabel}
              </text>
              <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <div style={{ flexGrow: 1, minWidth: 0 }}>
                  <Input
                    value={fontDraft}
                    onChange={setFontDraft}
                    placeholder={TEXTS.terminalFontCustomHint}
                    mono
                    testId="setting-terminal-font-custom"
                  />
                </div>
                <Button variant="primary" icon="save" onClick={handleSaveFontFamily} width={96} testId="setting-save-terminal-font">
                  {TEXTS.save}
                </Button>
              </div>
              <FieldHint>{TEXTS.terminalFontCustomDesc}</FieldHint>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans }}>
                {TEXTS.terminalPreviewLabel}
              </text>
              <text
                testId="setting-terminal-font-preview"
                style={{
                  fontSize: settings.terminalFontSize,
                  fontFamily: settings.terminalFontFamily || t.font.mono,
                  color: t.text.secondary,
                }}>
                {TERMINAL_FONT_PREVIEW_TEXT}
              </text>
            </div>
          </Card>
        </div>
      )}
    </PageScaffold>
  )
}

function envCheckLabel(envMode: EnvMode): string {
  // 三态各配文案：embedded 与 portable 的"内置"语义不同（exe 运行时 vs env/ 目录）
  if (envMode === 'embedded') return TEXTS.checkEnvEmbedded
  return envMode === 'system' ? '检查系统环境' : TEXTS.checkEnv
}
