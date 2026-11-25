/**
 * 删除服务端插件确认对话框（400 宽，形状对齐 DeleteExtensionDialog）：
 * 名称 + 路径 + 不可恢复提示；删除后需重启 SillyTavern 才卸载已加载插件。
 */
import { useUiState } from '../../stores/uiState'
import { uiStateActions } from '../../stores/uiState'
import {
  extensionDisplayFields,
  getExtensionManager,
  type ServerPluginInfo,
} from '../../services/extensions'
import { useTerminalLogs } from '../../stores/terminalLogs'
import { useTheme } from '../theme'
import { Button } from '../components/Button'
import { Modal, useModalClose } from '../components/Modal'

const TEXTS = {
  title: '确认删除服务端插件',
  body: (name: string) => `确定要删除服务端插件 "${name}" 吗？`,
  irreversible: '此操作不可恢复！重启 SillyTavern 后才会完全卸载。',
  nameLabel: '插件名称',
  cancel: '取消',
  remove: '删除',
} as const

export interface DeleteServerPluginDialogProps {
  plugin: ServerPluginInfo
}

function DeleteServerPluginActions({ plugin }: DeleteServerPluginDialogProps) {
  const requestClose = useModalClose()

  const handleDelete = (): void => {
    requestClose()
    const manager = getExtensionManager({
      log: (message) => useTerminalLogs.getState().appendLine(message),
    })
    const result = manager.deleteServerPlugin(plugin)
    uiStateActions.pushToast(result.ok ? 'success' : 'error', result.message)
    uiStateActions.bumpExtensions()
  }

  return (
    <>
      <Button
        variant="quietDanger"
        icon="trash"
        onClick={handleDelete}
        testId="delete-server-plugin-confirm">
        {TEXTS.remove}
      </Button>
      <Button variant="primary" onClick={requestClose} testId="delete-server-plugin-cancel">
        {TEXTS.cancel}
      </Button>
    </>
  )
}

export function DeleteServerPluginDialog({ plugin }: DeleteServerPluginDialogProps) {
  const t = useTheme()
  const fields = extensionDisplayFields(plugin)

  return (
    <Modal
      open
      width={400}
      title={TEXTS.title}
      onClose={() => useUiState.getState().closeTopDialog()}
      actions={<DeleteServerPluginActions plugin={plugin} />}>
      <text style={{ fontSize: 13, fontWeight: 500, color: t.text.primary, fontFamily: t.font.sans }}>
        {TEXTS.body(fields.displayName)}
      </text>
      <div style={{ height: 4 }} />
      <text style={{ fontSize: 11, color: t.text.muted, fontFamily: t.font.mono }}>
        {`${TEXTS.nameLabel}: ${plugin.name}`}
      </text>
      <text style={{ fontSize: 11, color: t.text.muted, fontFamily: t.font.mono }}>
        {plugin.path}
      </text>
      <div style={{ height: 6 }} />
      <text style={{ fontSize: 13, color: t.status.error, fontFamily: t.font.sans }}>
        {TEXTS.irreversible}
      </text>
    </Modal>
  )
}
