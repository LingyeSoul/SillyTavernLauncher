/**
 * 扩展视图（设计 §4.4，2026-09-20 分 tab 对齐设置页；2026-11-24 增加服务端插件 tab）：
 * - 全局扩展 / 用户扩展 / 服务端插件（SillyTavern/plugins）三 tab；
 * - 服务端插件 tab 提供 enableServerPlugins 总开关（config.yaml 落盘，重启酒馆生效）；
 * - 「检查更新」批量探测 Git 检出（spawn → git fetch + 祖先比较；embedded → isoGit），
 *   单卡「更新」走 fast-forward，脏工作区拒绝不覆盖用户修改。
 * DEVIATION: §4.4 原单滚动型（heading 随内容滚动）→ 固定头 + SmartScroll → 分 tab
 * （设置页同款「固定头 + tab 栏 + scrollKey 重挂」形态）：workspace-heading + 安装按钮组
 * + tab 栏固定不随内容滚动，tab 内列表滚动（切 tab 重挂回顶部）。tab 标签携带计数。
 * 扩展卡图标：无图标资源时回退 28px bg-elevated + 首字母（manifest 无图标字段的常态）。
 * 安装/删除/移动全部经对话框确认（dialogs/gitInstall、zipInstall、deleteExtension、
 * deleteServerPlugin）；安装对话框的目标选择包含服务端插件（落点 SillyTavern/plugins）。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  extensionDisplayFields,
  getExtensionManager,
  type ExtensionInfo,
  type RepoUpdateState,
  type RepoUpdateStatus,
  type ServerPluginInfo,
} from '../../services/extensions'
import { useTerminalLogs } from '../../stores/terminalLogs'
import { uiStateActions, useUiState } from '../../stores/uiState'
import type { UITheme } from '../../theme'
import { useTheme } from '../theme'
import { Button } from '../components/Button'
import { EmptyState } from '../components/EmptyState'
import { FieldHint } from '../components/FieldHint'
import { PageHeader } from '../components/PageHeader'
import { PageScaffold } from '../components/PageScaffold'
import { SwitchRow } from '../components/Switch'
import { TabItem } from '../components/TabItem'
import { Tooltip } from '../components/Tooltip'

type ExtensionsTabId = 'global' | 'user' | 'server'
type UpdateStatusMap = Record<string, RepoUpdateStatus>

const TEXTS = {
  title: '扩展管理',
  subtitle: '管理 SillyTavern 的全局/用户扩展与服务端插件',
  tabGlobal: '全局扩展',
  tabUser: '用户扩展',
  tabServer: '服务端插件',
  gitInstall: 'Git 安装',
  zipInstall: 'ZIP 安装',
  checkUpdates: '检查更新',
  checkingUpdates: '检查中...',
  globalPathHint: '全局扩展对所有用户生效，路径: SillyTavern/public/scripts/extensions/third-party',
  userPathHint: '用户扩展仅对当前用户生效，路径: SillyTavern/data/default-user/extensions',
  serverPathHint: '服务端插件在 SillyTavern/plugins 下，酒馆启动时加载（目录包或单个 .js/.cjs/.mjs）',
  serverEnable: '启用服务端插件',
  serverEnableDesc: '关闭时酒馆不会加载 plugins/ 下的插件；修改后需重启 SillyTavern',
  emptyGlobal: '暂无全局扩展',
  emptyUser: '暂无用户扩展',
  emptyServer: '暂无服务端插件',
  emptyHint: '通过右上角的 Git 安装或 ZIP 安装添加扩展',
  serverEmptyHint: '通过右上角 Git/ZIP 安装，或将插件目录放入 SillyTavern/plugins 后重启酒馆',
  move: '移动',
  moveGlobalToUser: '移动到用户扩展',
  moveUserToGlobal: '移动到全局扩展',
  remove: '删除',
  update: '更新',
  updating: '更新中...',
  invalidExt: '无效扩展',
  author: '作者',
  name: '名称',
} as const

/** tab 元数据按 id 聚合：标签/路径提示/空态一体（消灭散落的同 id 三元链） */
const TAB_META: Record<
  ExtensionsTabId,
  { label: string; pathHint: string; emptyTitle: string; emptyHint: string }
> = {
  global: {
    label: TEXTS.tabGlobal,
    pathHint: TEXTS.globalPathHint,
    emptyTitle: TEXTS.emptyGlobal,
    emptyHint: TEXTS.emptyHint,
  },
  user: {
    label: TEXTS.tabUser,
    pathHint: TEXTS.userPathHint,
    emptyTitle: TEXTS.emptyUser,
    emptyHint: TEXTS.emptyHint,
  },
  server: {
    label: TEXTS.tabServer,
    pathHint: TEXTS.serverPathHint,
    emptyTitle: TEXTS.emptyServer,
    emptyHint: TEXTS.serverEmptyHint,
  },
}

/** tab 顺序即默认关注顺序：全局 → 用户 → 服务端（默认激活第一项） */
const TAB_ORDER: ExtensionsTabId[] = ['global', 'user', 'server']

function updateStatusColor(t: UITheme, state: RepoUpdateState): string {
  if (state === 'update-available' || state === 'diverged') return t.status.warning
  if (state === 'up-to-date') return t.status.success
  if (state === 'failed') return t.status.error
  return t.text.muted
}

function UpdateStatusLine({ status, testId }: { status: RepoUpdateStatus; testId: string }) {
  const t = useTheme()
  return (
    <div testId={testId}>
      <text
        style={{
          fontSize: t.fs.micro,
          color: updateStatusColor(t, status.state),
          fontFamily: t.font.sans,
        }}>
        {status.message}
      </text>
    </div>
  )
}

export function ExtensionsView() {
  const t = useTheme()
  const [activeTab, setActiveTab] = useState<ExtensionsTabId>('global')
  const [globalExts, setGlobalExts] = useState<ExtensionInfo[]>([])
  const [userExts, setUserExts] = useState<ExtensionInfo[]>([])
  const [serverPlugins, setServerPlugins] = useState<ServerPluginInfo[]>([])
  const [serverPluginsEnabled, setServerPluginsEnabled] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusMap>({})
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingPath, setUpdatingPath] = useState<string | null>(null)
  // 安装/删除/移动对话框完成后 bump 此计数，驱动本视图重扫（Bug#3：列表不刷新）
  const extensionsVersion = useUiState((s) => s.extensionsVersion)

  const refresh = useCallback(() => {
    // 日志统一进终端（Bug#7：原先只进 console）
    const manager = getExtensionManager({
      log: (message) => useTerminalLogs.getState().appendLine(message),
    })
    const all = manager.getAllExtensions()
    setGlobalExts(all.global)
    setUserExts(all.user)
    setServerPlugins(manager.scanServerPlugins())
    setServerPluginsEnabled(manager.serverPluginsEnabled())
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh, extensionsVersion])

  const tabLists: Record<ExtensionsTabId, Array<ExtensionInfo | ServerPluginInfo>> = {
    global: globalExts,
    user: userExts,
    server: serverPlugins,
  }

  const checkUpdates = useCallback(() => {
    if (checkingUpdates || updatingPath !== null) return
    const manager = getExtensionManager({
      log: (message) => useTerminalLogs.getState().appendLine(message),
    })
    const targetPaths = [
      ...globalExts.map((ext) => ext.path),
      ...userExts.map((ext) => ext.path),
      ...serverPlugins.map((plugin) => plugin.path),
    ]
    if (targetPaths.length === 0) {
      uiStateActions.pushToast('info', '没有可检查的扩展或服务端插件')
      return
    }
    setCheckingUpdates(true)
    setUpdateStatus({})
    void (async () => {
      const results: UpdateStatusMap = {}
      let updatable = 0
      let current = 0
      let failed = 0
      let skipped = 0
      try {
        for (const targetPath of targetPaths) {
          let result: RepoUpdateStatus
          try {
            result = await manager.checkUpdate(targetPath)
          } catch (err) {
            result = {
              state: 'failed',
              message: `检查失败: ${err instanceof Error ? err.message : String(err)}`,
              currentCommit: null,
              remoteCommit: null,
            }
          }
          results[targetPath] = result
          setUpdateStatus({ ...results })
          if (result.state === 'update-available') updatable += 1
          else if (result.state === 'up-to-date') current += 1
          else if (result.state === 'failed') failed += 1
          else skipped += 1
        }
        const summary = `更新检查完成：${updatable} 个可更新 / ${current} 个已最新 / ${failed} 个检查失败 / ${skipped} 个跳过`
        useTerminalLogs.getState().appendLine(summary)
        uiStateActions.pushToast(updatable > 0 ? 'info' : 'success', summary)
      } finally {
        setCheckingUpdates(false)
      }
    })()
  }, [checkingUpdates, updatingPath, globalExts, userExts, serverPlugins])

  const updateItem = useCallback(
    (targetPath: string, restartRequired: boolean) => {
      if (updatingPath !== null || checkingUpdates) return
      setUpdatingPath(targetPath)
      const manager = getExtensionManager({
        log: (message) => useTerminalLogs.getState().appendLine(message),
      })
      void manager
        .updateManagedItem(targetPath)
        .then((result) => {
          setUpdatingPath(null)
          const message =
            result.ok && restartRequired
              ? `${result.message}（重启 SillyTavern 后生效）`
              : result.message
          uiStateActions.pushToast(result.ok ? 'success' : 'error', message)
          if (result.ok) {
            setUpdateStatus((prev) => {
              const next = { ...prev }
              delete next[targetPath]
              return next
            })
            uiStateActions.bumpExtensions()
          }
        })
        .catch((err) => {
          setUpdatingPath(null)
          uiStateActions.pushToast(
            'error',
            `更新失败: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
    },
    [updatingPath, checkingUpdates],
  )

  const toggleServerPlugins = useCallback((next: boolean) => {
    const manager = getExtensionManager({
      log: (message) => useTerminalLogs.getState().appendLine(message),
    })
    const result = manager.setServerPluginsEnabled(next)
    if (result.ok) {
      setServerPluginsEnabled(next)
      uiStateActions.pushToast('success', result.message)
    } else {
      uiStateActions.pushToast('error', result.message)
    }
  }, [])

  /** 单 tab 内容：路径提示 + 列表（列表型 section 不包 Card：行自身即卡片，
   *  同 SyncView 发现列表先例）；提示/空态标题出自 TAB_META */
  const renderTabContent = (id: ExtensionsTabId): ReactElement => {
    if (id === 'server') {
      const meta = TAB_META.server
      return (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <FieldHint style={{ marginBottom: t.space.fieldGap }}>{meta.pathHint}</FieldHint>
          <div
            style={{
              marginBottom: t.space.fieldGap,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 4,
              paddingBottom: 4,
              backgroundColor: t.bg.surface,
              borderWidth: 1,
              borderColor: t.border.subtle,
              borderRadius: t.radius.md,
            }}>
            <SwitchRow
              label={TEXTS.serverEnable}
              desc={TEXTS.serverEnableDesc}
              on={serverPluginsEnabled}
              onChange={toggleServerPlugins}
              testId="server-plugins-enabled"
            />
          </div>
          {serverPlugins.length === 0 ? (
            <EmptyState icon="puzzle" title={meta.emptyTitle} hint={meta.emptyHint} />
          ) : (
            serverPlugins.map((plugin) => (
              <ServerPluginCard
                key={plugin.path}
                plugin={plugin}
                status={updateStatus[plugin.path]}
                updating={updatingPath === plugin.path}
                busy={checkingUpdates || updatingPath !== null}
                onUpdate={updateItem}
              />
            ))
          )}
        </div>
      )
    }
    const meta = TAB_META[id]
    const exts: ExtensionInfo[] = id === 'global' ? globalExts : userExts
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <FieldHint style={{ marginBottom: t.space.fieldGap }}>{meta.pathHint}</FieldHint>
        {exts.length === 0 ? (
          <EmptyState icon="puzzle" title={meta.emptyTitle} hint={meta.emptyHint} />
        ) : (
          exts.map((ext) => (
            <ExtensionCard
              key={ext.path}
              ext={ext}
              status={updateStatus[ext.path]}
              updating={updatingPath === ext.path}
              busy={checkingUpdates || updatingPath !== null}
              onUpdate={updateItem}
              onChanged={refresh}
            />
          ))
        )}
      </div>
    )
  }

  return (
    <PageScaffold
      contentKey={`${globalExts.length}-${userExts.length}-${serverPlugins.length}`}
      scrollKey={activeTab}
      testId="extensions-tab-scroll"
      header={
        <>
          <PageHeader
            title={TEXTS.title}
            subtitle={TEXTS.subtitle}
            actions={
              <div style={{ display: 'flex', flexDirection: 'row', gap: 8 }}>
                <Button
                  variant="default"
                  icon="refresh"
                  disabled={checkingUpdates || updatingPath !== null}
                  onClick={checkUpdates}
                  testId="ext-check-updates">
                  {checkingUpdates ? TEXTS.checkingUpdates : TEXTS.checkUpdates}
                </Button>
                <Button
                  variant="primary"
                  icon="box"
                  onClick={() => uiStateActions.openDialog({ kind: 'gitInstall', target: activeTab })}
                  testId="ext-git-install">
                  {TEXTS.gitInstall}
                </Button>
                <Button
                  variant="default"
                  icon="archive"
                  onClick={() => uiStateActions.openDialog({ kind: 'zipInstall', target: activeTab })}
                  testId="ext-zip-install">
                  {TEXTS.zipInstall}
                </Button>
              </div>
            }
          />
          {/* tab 栏：底部 1px 分隔线由 PageScaffold 收口（激活下划线压线） */}
          <div style={{ display: 'flex', flexDirection: 'row', gap: 4 }}>
            {TAB_ORDER.map((id) => (
              <TabItem
                key={id}
                label={TAB_META[id].label}
                active={activeTab === id}
                onClick={() => setActiveTab(id)}
                testId={`extensions-tab-${id}`}
                count={tabLists[id].length}
              />
            ))}
          </div>
        </>
      }>
      {/* 滚动区仅 tab 内容：scrollKey 按 tab 重挂 → 切 tab 回到顶部（设置页同款） */}
      {renderTabContent(activeTab)}
    </PageScaffold>
  )
}

function ExtensionCard({
  ext,
  status,
  updating,
  busy,
  onUpdate,
  onChanged,
}: {
  ext: ExtensionInfo
  status: RepoUpdateStatus | undefined
  updating: boolean
  busy: boolean
  onUpdate: (targetPath: string, restartRequired: boolean) => void
  onChanged: () => void
}) {
  const t = useTheme()
  const fields = extensionDisplayFields(ext)
  const initial = (fields.displayName || ext.name).charAt(0).toUpperCase() || '?'
  const isGlobal = ext.extType === 'global'

  const doMove = (): void => {
    const manager = getExtensionManager()
    const target = isGlobal ? 'user' : 'global'
    const result = manager.moveExtension(ext, target)
    if (result.ok) uiStateActions.pushToast('success', result.message)
    else uiStateActions.pushToast('error', result.message)
    onChanged()
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        minHeight: 56,
        paddingLeft: 12,
        paddingRight: 8,
        paddingTop: 8,
        paddingBottom: 8,
        marginBottom: t.space.cardGap,
        backgroundColor: t.bg.surface,
        borderWidth: 1,
        borderColor: ext.isValid ? t.border.subtle : t.status.warning,
        borderRadius: t.radius.md,
      }}>
      {/* 图标回退：28px bg-elevated + 首字母（manifest 无图标字段） */}
      <div
        style={{
          width: 28,
          height: 28,
          borderRadius: t.radius.md,
          backgroundColor: t.bg.elevated,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}>
        <text
          style={{
            fontSize: t.fs.field,
            fontWeight: 600,
            color: t.text.secondary,
            fontFamily: t.font.sans,
          }}>
          {initial}
        </text>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
          {/* displayName 来自第三方 manifest 可任意长：flex 行内 text 收不了缩
              （auto min-size）会撑爆卡片行；minWidth:0 即解锁收缩折行（flex-text-
              shrink.test 实证，无需 flexGrow——版本号须与名称保持相邻） */}
          <text
            style={{
              fontSize: t.fs.field,
              fontWeight: 500,
              color: ext.isValid ? t.text.primary : t.status.warning,
              fontFamily: t.font.sans,
              minWidth: 0,
              whiteSpace: 'normal',
            }}>
            {fields.displayName}
          </text>
          <text style={{ fontSize: t.fs.micro, color: t.text.muted, fontFamily: t.font.mono }}>
            {`v${fields.version}`}
          </text>
          {!ext.isValid && (
            <text style={{ fontSize: t.fs.micro, color: t.status.warning, fontFamily: t.font.sans }}>
              {TEXTS.invalidExt}
            </text>
          )}
        </div>
        <text style={{ fontSize: t.fs.micro, color: t.text.muted, fontFamily: t.font.sans }}>
          {`${TEXTS.author}: ${fields.author} · ${TEXTS.name}: ${ext.name}`}
        </text>
        {!ext.isValid && (
          <text style={{ fontSize: t.fs.micro, color: t.status.warning, fontFamily: t.font.sans }}>
            {ext.errorMsg}
          </text>
        )}
        {status && (
          <UpdateStatusLine status={status} testId={`ext-update-status-${ext.name}`} />
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'row', gap: 4, flexShrink: 0 }}>
        {ext.isGitRepo === true && (
          <Tooltip label={TEXTS.update}>
            <Button
              variant="quiet"
              icon="download"
              disabled={busy}
              onClick={() => onUpdate(ext.path, false)}
              testId={`ext-update-${ext.name}`}>
              {updating ? TEXTS.updating : TEXTS.update}
            </Button>
          </Tooltip>
        )}
        <Tooltip label={isGlobal ? TEXTS.moveGlobalToUser : TEXTS.moveUserToGlobal}>
          <Button variant="quiet" onClick={doMove} testId={`ext-move-${ext.name}`}>
            {TEXTS.move}
          </Button>
        </Tooltip>
        <Button
          variant="quietDanger"
          icon="trash"
          onClick={() => uiStateActions.openDialog({ kind: 'deleteExtension', ext })}
          testId={`ext-delete-${ext.name}`}>
          {TEXTS.remove}
        </Button>
      </div>
    </div>
  )
}

function ServerPluginCard({
  plugin,
  status,
  updating,
  busy,
  onUpdate,
}: {
  plugin: ServerPluginInfo
  status: RepoUpdateStatus | undefined
  updating: boolean
  busy: boolean
  onUpdate: (targetPath: string, restartRequired: boolean) => void
}) {
  const t = useTheme()
  const fields = extensionDisplayFields(plugin)
  const initial = (fields.displayName || plugin.name).charAt(0).toUpperCase() || '?'

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        minHeight: 56,
        paddingLeft: 12,
        paddingRight: 8,
        paddingTop: 8,
        paddingBottom: 8,
        marginBottom: t.space.cardGap,
        backgroundColor: t.bg.surface,
        borderWidth: 1,
        borderColor: plugin.isValid ? t.border.subtle : t.status.warning,
        borderRadius: t.radius.md,
      }}>
      <div
        style={{
          width: 28,
          height: 28,
          borderRadius: t.radius.md,
          backgroundColor: t.bg.elevated,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}>
        <text
          style={{
            fontSize: t.fs.field,
            fontWeight: 600,
            color: t.text.secondary,
            fontFamily: t.font.sans,
          }}>
          {initial}
        </text>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
          <text
            style={{
              fontSize: t.fs.field,
              fontWeight: 500,
              color: plugin.isValid ? t.text.primary : t.status.warning,
              fontFamily: t.font.sans,
              minWidth: 0,
              whiteSpace: 'normal',
            }}>
            {fields.displayName}
          </text>
          <text style={{ fontSize: t.fs.micro, color: t.text.muted, fontFamily: t.font.mono }}>
            {`v${fields.version}`}
          </text>
          {!plugin.isValid && (
            <text style={{ fontSize: t.fs.micro, color: t.status.warning, fontFamily: t.font.sans }}>
              {TEXTS.invalidExt}
            </text>
          )}
        </div>
        <text style={{ fontSize: t.fs.micro, color: t.text.muted, fontFamily: t.font.sans }}>
          {`${TEXTS.author}: ${fields.author} · ${TEXTS.name}: ${plugin.name}`}
        </text>
        {!plugin.isValid && (
          <text style={{ fontSize: t.fs.micro, color: t.status.warning, fontFamily: t.font.sans }}>
            {plugin.errorMsg}
          </text>
        )}
        {status && (
          <UpdateStatusLine status={status} testId={`server-plugin-update-status-${plugin.name}`} />
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'row', gap: 4, flexShrink: 0 }}>
        {plugin.isGitRepo && (
          <Tooltip label={TEXTS.update}>
            <Button
              variant="quiet"
              icon="download"
              disabled={busy}
              onClick={() => onUpdate(plugin.path, true)}
              testId={`server-plugin-update-${plugin.name}`}>
              {updating ? TEXTS.updating : TEXTS.update}
            </Button>
          </Tooltip>
        )}
        <Button
          variant="quietDanger"
          icon="trash"
          onClick={() => uiStateActions.openDialog({ kind: 'deleteServerPlugin', plugin })}
          testId={`server-plugin-delete-${plugin.name}`}>
          {TEXTS.remove}
        </Button>
      </div>
    </div>
  )
}
