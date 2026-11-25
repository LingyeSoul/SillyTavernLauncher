/**
 * 扩展安装对话框 ×2（设计 §4.7）：
 * - Git 安装（480）：仓库 URL input mono 13 + 安装目标 Select（全局/用户/服务端插件）。
 * - ZIP 安装（480）：路径只读 input mono + 浏览…（PowerShell OpenFileDialog）+ 目标 Select。
 * 校验语义 ← extension_page（http(s)/git@ 前缀、非空 ZIP 路径）；安装有 busy 状态反馈
 * （内联不确定进度条；busy 期间可关窗后台继续——安装无中止协议故不被取消，
 * 完成/失败经 toast 送达；在途锁防同/异对话框并发装互相踩踏）。
 */
import { useState } from 'react'
import { getExtensionManager, type InstallTarget } from '../../services/extensions'
import { pickZipFile } from '../../services/platform'
import { useTerminalLogs } from '../../stores/terminalLogs'
import { uiStateActions, useUiState } from '../../stores/uiState'
import { useTheme } from '../theme'
import { Button } from '../components/Button'
import { Input } from '../components/Input'
import { Modal, useModalClose } from '../components/Modal'
import { ProgressBar } from '../components/ProgressBar'
import { Select } from '../components/Select'

const TEXTS = {
  gitTitle: '从 Git 安装扩展 / 插件',
  gitHint: '支持 GitHub 仓库，自动使用设置的镜像源加速下载',
  gitUrlLabel: 'Git 仓库地址',
  gitUrlEmpty: '请输入 Git 仓库地址',
  gitUrlInvalid: '无效的 Git 仓库地址',
  zipTitle: '从 ZIP 安装扩展 / 插件',
  zipHint: '请选择 ZIP 文件或输入文件路径',
  zipPathLabel: 'ZIP 文件路径',
  zipPathPlaceholder: '请选择 ZIP 文件',
  zipBrowse: '浏览…',
  zipEmpty: '请选择 ZIP 文件',
  targetLabel: '安装到',
  install: '安装',
  installing: '安装中...',
  cancel: '取消',
  background: '后台继续',
  inFlight: '已有扩展安装任务进行中，请等待完成',
} as const

/** 扩展安装在途锁 + 解散标记（模块级，Git/ZIP 两对话框共用）：关窗后台继续后
 *  对话框卸载、组件 state 丢失；在途期间拒绝并发安装（同仓库双克隆/并发解压
 *  会互相踩踏），完成收尾按解散标记决定是否替用户关窗 */
let extInstallInFlight = false
let extInstallDismissed = false

const TARGET_ITEMS = [
  { value: 'global', label: '全局插件' },
  { value: 'user', label: '用户插件' },
  { value: 'server', label: '服务端插件' },
]

/** Escape 结算专用（PR4：动作按钮一律走 useModalClose 的 requestClose 播退场；
 *  此 helper 只剩 Modal onClose 结算回调一处用途——直呼真卸载，见 Modal.tsx 头注释） */
function closeTop(): void {
  useUiState.getState().closeTopDialog()
}

/** Git 安装动作区（Provider 子树内取 useModalClose）：取消/异步收尾统一播退场 */
function GitInstallActions({
  url,
  target,
  installing,
  setInstalling,
}: {
  url: string
  target: InstallTarget
  installing: boolean
  setInstalling: (v: boolean) => void
}) {
  const requestClose = useModalClose()

  const handleInstall = (): void => {
    const trimmed = url.trim()
    if (!trimmed) {
      uiStateActions.pushToast('error', TEXTS.gitUrlEmpty)
      return
    }
    // ← extension_page 的 URL 校验（http:// / https:// / git@）
    if (!(trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('git@'))) {
      uiStateActions.pushToast('error', TEXTS.gitUrlInvalid)
      return
    }
    if (extInstallInFlight) {
      uiStateActions.pushToast('info', TEXTS.inFlight)
      return
    }
    extInstallInFlight = true
    extInstallDismissed = false
    // busy 态期间对话框可关窗后台继续（安装日志本就落终端日志页，见下方 log 回调）
    setInstalling(true)
    void (async () => {
      const manager = getExtensionManager({
        log: (message) => useTerminalLogs.getState().appendLine(message),
      })
      const result =
        target === 'server'
          ? await manager.installServerPluginFromGit(trimmed)
          : await manager.installFromGit(trimmed, target)
      const message =
        result.ok && target === 'server'
          ? `${result.message}（重启 SillyTavern 后生效）`
          : result.message
      uiStateActions.pushToast(result.ok ? 'success' : 'error', message)
      // 安装完成后 bump 计数驱动 ExtensionsView 重扫；用户已关窗则不再替其关顶层对话框
      uiStateActions.bumpExtensions()
      if (!extInstallDismissed) requestClose()
    })().finally(() => {
      extInstallInFlight = false
    })
  }

  return (
    <>
      <Button variant="quiet" onClick={requestClose} testId="git-install-cancel">
        {installing ? TEXTS.background : TEXTS.cancel}
      </Button>
      <Button variant="primary" icon="download" disabled={installing} onClick={handleInstall} testId="git-install-confirm">
        {installing ? TEXTS.installing : TEXTS.install}
      </Button>
    </>
  )
}

export interface GitInstallDialogProps {
  initialTarget: InstallTarget
}

export function GitInstallDialog({ initialTarget }: GitInstallDialogProps) {
  const t = useTheme()
  const [url, setUrl] = useState('')
  const [target, setTarget] = useState<InstallTarget>(initialTarget)
  const [installing, setInstalling] = useState(false)
  const handleTargetChange = (value: string): void => {
    if (value === 'global' || value === 'user' || value === 'server') setTarget(value)
  }

  return (
    <Modal
      open
      width={480}
      title={TEXTS.gitTitle}
      // 全阶段可关（R1 进度不囚禁）：busy 关窗 = 后台继续，标记解散避免完成时误关顶层对话框
      onClose={() => {
        if (extInstallInFlight) extInstallDismissed = true
        closeTop()
      }}
      actions={
        <GitInstallActions url={url} target={target} installing={installing} setInstalling={setInstalling} />
      }>
      <text style={{ fontSize: 12, color: t.text.muted, fontFamily: t.font.sans, marginBottom: 8 }}>
        {TEXTS.gitHint}
      </text>
      <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, marginBottom: 4 }}>
        {TEXTS.gitUrlLabel}
      </text>
      <Input value={url} onChange={setUrl} mono testId="git-install-url" />
      <div style={{ height: 8 }} />
      <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, marginBottom: 4 }}>
        {TEXTS.targetLabel}
      </text>
      <Select items={TARGET_ITEMS} value={target} onValueChange={handleTargetChange} width={180} testId="git-install-target" />
      {installing && (
        <div style={{ marginTop: 10 }}>
          <ProgressBar testId="git-install-progress" />
        </div>
      )}
    </Modal>
  )
}

/** ZIP 安装动作区（Provider 子树内取 useModalClose）：取消/异步收尾统一播退场 */
function ZipInstallActions({
  path,
  target,
  installing,
  setInstalling,
}: {
  path: string
  target: InstallTarget
  installing: boolean
  setInstalling: (v: boolean) => void
}) {
  const requestClose = useModalClose()

  const handleInstall = (): void => {
    const trimmed = path.trim()
    if (!trimmed) {
      uiStateActions.pushToast('error', TEXTS.zipEmpty)
      return
    }
    if (extInstallInFlight) {
      uiStateActions.pushToast('info', TEXTS.inFlight)
      return
    }
    extInstallInFlight = true
    extInstallDismissed = false
    // busy 态期间对话框可关窗后台继续（同 Git 安装）
    setInstalling(true)
    void (async () => {
      const manager = getExtensionManager({
        log: (message) => useTerminalLogs.getState().appendLine(message),
      })
      const result =
        target === 'server'
          ? manager.installServerPluginFromZip(trimmed)
          : manager.installFromZip(trimmed, target)
      const message =
        result.ok && target === 'server'
          ? `${result.message}（重启 SillyTavern 后生效）`
          : result.message
      uiStateActions.pushToast(result.ok ? 'success' : 'error', message)
      uiStateActions.bumpExtensions()
      if (!extInstallDismissed) requestClose()
    })().finally(() => {
      extInstallInFlight = false
    })
  }

  return (
    <>
      <Button variant="quiet" onClick={requestClose} testId="zip-install-cancel">
        {installing ? TEXTS.background : TEXTS.cancel}
      </Button>
      <Button variant="primary" icon="archive" disabled={installing} onClick={handleInstall} testId="zip-install-confirm">
        {installing ? TEXTS.installing : TEXTS.install}
      </Button>
    </>
  )
}

export interface ZipInstallDialogProps {
  initialTarget: InstallTarget
}

export function ZipInstallDialog({ initialTarget }: ZipInstallDialogProps) {
  const t = useTheme()
  const [path, setPath] = useState('')
  const [target, setTarget] = useState<InstallTarget>(initialTarget)
  const [installing, setInstalling] = useState(false)
  const [picking, setPicking] = useState(false)
  const handleTargetChange = (value: string): void => {
    if (value === 'global' || value === 'user' || value === 'server') setTarget(value)
  }

  const handleBrowse = (): void => {
    setPicking(true)
    void pickZipFile().then((picked) => {
      setPicking(false)
      if (picked) setPath(picked)
    })
  }

  return (
    <Modal
      open
      width={480}
      title={TEXTS.zipTitle}
      // 同 Git 安装：busy 关窗 = 后台继续
      onClose={() => {
        if (extInstallInFlight) extInstallDismissed = true
        closeTop()
      }}
      actions={
        <ZipInstallActions path={path} target={target} installing={installing} setInstalling={setInstalling} />
      }>
      <text style={{ fontSize: 12, color: t.text.muted, fontFamily: t.font.sans, marginBottom: 8 }}>
        {TEXTS.zipHint}
      </text>
      <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, marginBottom: 4 }}>
        {TEXTS.zipPathLabel}
      </text>
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <div style={{ flexGrow: 1, minWidth: 0 }}>
          <Input value={path} onChange={setPath} placeholder={TEXTS.zipPathPlaceholder} mono testId="zip-install-path" />
        </div>
        <Button variant="default" icon="folder" disabled={picking} onClick={handleBrowse} testId="zip-install-browse">
          {TEXTS.zipBrowse}
        </Button>
      </div>
      <div style={{ height: 8 }} />
      <text style={{ fontSize: 13, color: t.text.primary, fontFamily: t.font.sans, marginBottom: 4 }}>
        {TEXTS.targetLabel}
      </text>
      <Select items={TARGET_ITEMS} value={target} onValueChange={handleTargetChange} width={180} testId="zip-install-target" />
      {installing && (
        <div style={{ marginTop: 10 }}>
          <ProgressBar testId="zip-install-progress" />
        </div>
      )}
    </Modal>
  )
}
