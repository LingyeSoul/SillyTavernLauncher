/**
 * ← tests/test_st_config.py（SillyTavernConfigTests）语义等价移植：
 * eemeli/yaml 注释 round-trip、未知字段保留、非法节回退安全默认、
 * whitelist.txt 一次性迁移、智能子网白名单、unified 双向同步、原子写、损坏配置备份。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDocument } from 'yaml'
import {
  DEFAULT_PRIVATE_ADDRESS_RANGES,
  StConfig,
  isValidIpOrPattern,
} from '../services/stConfig'

let tempDir: string
let baseDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'stl-stcfg-'))
  baseDir = join(tempDir, 'SillyTavern')
  mkdirSync(baseDir, { recursive: true })
})

afterEach(() => {
  rmSync(tempDir, { force: true, recursive: true })
})

function writeConfig(content: string): void {
  writeFileSync(join(baseDir, 'config.yaml'), content, 'utf8')
}

function readConfigText(): string {
  return readFileSync(join(baseDir, 'config.yaml'), 'utf8')
}

function readConfigRoot(): Record<string, unknown> {
  return parseDocument(readConfigText()).toJS() as Record<string, unknown>
}

const fakeIp = (ip: string | null) => async (): Promise<string | null> => ip

describe('StConfig（← st/config.py stcfg）', () => {
  it('注释与未知字段在读写 round-trip 后保留（eemeli/yaml AST）', () => {
    writeConfig([
      '# 顶部注释：SillyTavern 配置',
      'listen: false  # 行尾注释',
      'port: 8000',
      'dataRoot: ./data  # 非托管键必须原样保留',
      'whitelist:',
      '  - ::1',
      '  - 127.0.0.1',
      'privateAddressWhitelist:',
      '  enabled: true',
      '  allowUnresolvedHosts: true',
      '  customOption: keep-me',
      '  log:',
      '    blockedRequests: false',
      '    allowedRequests: true',
      '  allowedRanges:',
      '    - 192.168.50.*',
      '',
    ].join('\n'))

    const config = new StConfig({ baseDir })
    expect(config.privateAddressWhitelistEnabled).toBe(true)
    expect(config.privateAddressAllowUnresolvedHosts).toBe(true)
    expect(config.privateAddressLogBlocked).toBe(false)
    expect(config.privateAddressLogAllowed).toBe(true)
    expect(config.privateAddressAllowedRanges).toEqual(['192.168.50.*'])

    config.privateAddressAllowedRanges.push('10.0.0.0/8')
    config.port = 8001
    config.save()

    const text = readConfigText()
    expect(text).toContain('# 顶部注释：SillyTavern 配置')
    expect(text).toContain('# 行尾注释')
    expect(text).toContain('# 非托管键必须原样保留')
    const saved = readConfigRoot()
    const pw = saved.privateAddressWhitelist as Record<string, unknown>
    expect(pw.customOption).toBe('keep-me')
    expect(pw.allowedRanges).toEqual(['192.168.50.*', '10.0.0.0/8'])
    expect(saved.dataRoot).toBe('./data')
    expect(saved.port).toBe(8001)
    expect(saved.listen).toBe(false)
  })

  it('扩展自动更新键：读写 config.yaml 且保留 extensions 其余字段与注释', () => {
    writeConfig([
      '# extensions 注释',
      'extensions:',
      '  enabled: true',
      '  models:',
      '    autoDownload: false',
      '  autoUpdate: false',
      'enableServerPluginsAutoUpdate: false',
      '',
    ].join('\n'))

    const config = new StConfig({ baseDir })
    expect(config.extensionsAutoUpdate).toBe(false)
    expect(config.serverPluginsAutoUpdate).toBe(false)

    expect(config.setExtensionsAutoUpdate(true)).toBe(true)
    expect(config.setServerPluginsAutoUpdate(true)).toBe(true)

    const saved = readConfigRoot()
    const extensions = saved.extensions as Record<string, unknown>
    expect(extensions.autoUpdate).toBe(true)
    expect(extensions.enabled).toBe(true)
    expect((extensions.models as Record<string, unknown>).autoDownload).toBe(false)
    expect(saved.enableServerPluginsAutoUpdate).toBe(true)
    expect(readConfigText()).toContain('# extensions 注释')
  })

  it('扩展自动更新键：保存失败回滚内存值（不谎报）', () => {
    writeConfig('extensions:\n  autoUpdate: true\nenableServerPluginsAutoUpdate: true\n')
    const config = new StConfig({ baseDir })
    // 目标位置换成目录 → rename 恒失败
    rmSync(join(baseDir, 'config.yaml'))
    mkdirSync(join(baseDir, 'config.yaml'))
    expect(config.setExtensionsAutoUpdate(false)).toBe(false)
    expect(config.extensionsAutoUpdate).toBe(true)
    expect(config.setServerPluginsAutoUpdate(false)).toBe(false)
    expect(config.serverPluginsAutoUpdate).toBe(true)
  })

  it('损坏的 config.yaml：加载先备份原文件，后续 save 不丢原文', () => {
    const corruptText = ['listen: true', 'port: [unclosed', 'customKey: keep-me', ''].join('\n')
    writeConfig(corruptText)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const config = new StConfig({ baseDir })
    errSpy.mockRestore()

    // 损坏原文先留档：命名与 config.json 备份一致（<文件名>.corrupt-<YYYYMMDD-HHmmss>）
    const backups = readdirSync(baseDir).filter((name) => name.startsWith('config.yaml.corrupt-'))
    expect(backups).toHaveLength(1)
    const backupPath = join(baseDir, backups[0] ?? '')
    expect(readFileSync(backupPath, 'utf8')).toBe(corruptText)

    // 备份后仍允许保存（不锁死应用），但用户原配置必须能从备份找回
    expect(config.save()).toBe(true)
    expect(readConfigText()).not.toBe(corruptText)
    expect(readFileSync(backupPath, 'utf8')).toBe(corruptText)
  })

  it('config.yaml 不存在时使用默认值，保存后创建目录与文件', () => {
    rmSync(baseDir, { force: true, recursive: true })
    const config = new StConfig({ baseDir })
    expect(config.listen).toBe(false)
    expect(config.port).toBe(8000)
    expect(config.whitelistIps).toEqual(['::1', '127.0.0.1'])
    expect(config.whitelistMode).toBe(true)
    expect(config.enableForwardedWhitelist).toBe(true)
    expect(config.extensionsAutoUpdate).toBe(true)
    expect(config.serverPluginsAutoUpdate).toBe(true)
    config.save()
    expect(existsSync(join(baseDir, 'config.yaml'))).toBe(true)
    // 缺失的 extensions 节由 save 补建，默认开启
    const saved = readConfigRoot()
    expect((saved.extensions as Record<string, unknown>).autoUpdate).toBe(true)
    expect(saved.enableServerPluginsAutoUpdate).toBe(true)
    // 原子写：无 .tmp 残留
    expect(existsSync(`${join(baseDir, 'config.yaml')}.tmp`)).toBe(false)
  })

  it('原子写：rename 最终失败时清理 .tmp 并返回 false', () => {
    writeConfig('listen: false\n')
    const config = new StConfig({ baseDir })
    // 目标位置换成目录 → rename 恒失败（不依赖真实文件占用）；重试耗尽后必须清理 .tmp
    rmSync(join(baseDir, 'config.yaml'))
    mkdirSync(join(baseDir, 'config.yaml'))
    expect(config.save()).toBe(false)
    expect(existsSync(join(baseDir, 'config.yaml.tmp'))).toBe(false)
  })

  it('非法 privateAddressWhitelist（标量）回退安全默认（← test_invalid_...）', () => {
    writeConfig('privateAddressWhitelist: invalid\n')
    const config = new StConfig({ baseDir })
    config.save()
    const saved = readConfigRoot().privateAddressWhitelist as Record<string, unknown>
    expect(saved.enabled).toBe(false)
    expect(saved.allowedRanges).toEqual([...DEFAULT_PRIVATE_ADDRESS_RANGES])
    const log = saved.log as Record<string, unknown>
    expect(log.blockedRequests).toBe(true)
    expect(log.allowedRequests).toBe(false)
  })

  it('whitelist.txt 一次性迁移：合并去重、写标记、删除旧文件、不重复执行', () => {
    writeConfig('listen: false\nwhitelist:\n  - ::1\n  - 127.0.0.1\n')
    writeFileSync(
      join(baseDir, 'whitelist.txt'),
      '192.168.1.10\n\n  192.168.1.20  \n192.168.1.10\n127.0.0.1\n',
      'utf8',
    )

    const config = new StConfig({ baseDir })
    // txt 顺序在前、原有 IP 去重后缀、重复行去重
    expect(config.whitelistIps).toEqual(['192.168.1.10', '192.168.1.20', '127.0.0.1', '::1'])
    expect(existsSync(join(baseDir, 'whitelist.txt'))).toBe(false)
    const saved = readConfigRoot()
    expect(saved._whitelist_migrated).toBe(true)
    expect(saved.whitelist).toEqual(['192.168.1.10', '192.168.1.20', '127.0.0.1', '::1'])

    // 第二次加载不再迁移（标记生效，且旧文件已删除）
    const config2 = new StConfig({ baseDir })
    expect(config2.whitelistIps).toEqual(config.whitelistIps)
  })

  it('createWhitelist：最小权限默认 + 当前网段只进入入站白名单（← test_create_...）', async () => {
    writeConfig('listen: false\n')
    const config = new StConfig({ baseDir, getLocalIp: fakeIp('192.168.42.17') })

    await expect(config.createWhitelist()).resolves.toBe(true)
    expect(config.privateAddressWhitelistEnabled).toBe(true)
    expect(config.whitelistIps).toContain('192.168.42.*')
    // 网段不得进入出站私有地址范围（最小权限）
    expect(config.privateAddressAllowedRanges).not.toContain('192.168.42.*')
    for (const range of DEFAULT_PRIVATE_ADDRESS_RANGES) {
      expect(config.privateAddressAllowedRanges).toContain(range)
    }
    expect(config.whitelistIps).toContain('127.0.0.1')
    expect(config.whitelistIps).toContain('::1')

    const saved = readConfigRoot().privateAddressWhitelist as Record<string, unknown>
    expect(saved.enabled).toBe(true)
    expect(saved.allowedRanges).not.toContain('192.168.42.*')
  })

  it('createWhitelist：save 失败返回 false（设置页不得弹成功）', async () => {
    writeConfig('listen: false\n')
    const config = new StConfig({ baseDir, getLocalIp: fakeIp('192.168.42.17') })
    // 替换 save 实现：避免依赖文件权限/占用等宿主环境（验收要求可注入）
    config.save = (): boolean => false

    await expect(config.createWhitelist()).resolves.toBe(false)
  })

  it('ensurePrivateFilterForListen：listen 未开启 → ok 且不落盘（适配 ST private request filter）', async () => {
    writeConfig('listen: false\n')
    const config = new StConfig({ baseDir })
    const before = readConfigText()
    await expect(config.ensurePrivateFilterForListen()).resolves.toBe('ok')
    expect(readConfigText()).toBe(before)
  })

  it('ensurePrivateFilterForListen：listen 开 + 过滤关（存量配置）→ 补开并补齐回环段，healed', async () => {
    writeConfig(
      ['listen: true', 'privateAddressWhitelist:', '  enabled: false', '  allowedRanges:', '    - 10.0.0.0/8', ''].join(
        '\n',
      ),
    )
    const config = new StConfig({ baseDir, getLocalIp: fakeIp('192.168.42.17') })

    await expect(config.ensurePrivateFilterForListen()).resolves.toBe('healed')
    expect(config.privateAddressWhitelistEnabled).toBe(true)
    // 已有网段保留、回环段补齐；沿用最小权限语义，不自动加当前网段
    expect(config.privateAddressAllowedRanges).toEqual(['10.0.0.0/8', ...DEFAULT_PRIVATE_ADDRESS_RANGES])

    const saved = readConfigRoot().privateAddressWhitelist as Record<string, unknown>
    expect(saved.enabled).toBe(true)
    expect(saved.allowedRanges).toEqual(['10.0.0.0/8', ...DEFAULT_PRIVATE_ADDRESS_RANGES])
  })

  it('ensurePrivateFilterForListen：过滤已开启 → ok 且不落盘', async () => {
    writeConfig(['listen: true', 'privateAddressWhitelist:', '  enabled: true', ''].join('\n'))
    const config = new StConfig({ baseDir })
    const before = readConfigText()
    await expect(config.ensurePrivateFilterForListen()).resolves.toBe('ok')
    expect(readConfigText()).toBe(before)
  })

  it('ensurePrivateFilterForListen：保存失败（目录不可创建）→ save-failed 且状态已置开', async () => {
    // 挡路文件占住父路径：ensureDirSync 抛错 → save() 返回 false（不依赖 mock）
    const blocker = join(tempDir, 'blocker')
    writeFileSync(blocker, 'x', 'utf8')
    const config = new StConfig({ baseDir: join(blocker, 'SillyTavern') })
    config.listen = true

    await expect(config.ensurePrivateFilterForListen()).resolves.toBe('save-failed')
    expect(config.privateAddressWhitelistEnabled).toBe(true)
  })

  it('ensureLoopbackRanges：缺失补齐、已存在不重复', () => {
    writeConfig(
      ['privateAddressWhitelist:', '  allowedRanges:', '    - 127.0.0.0/8', ''].join('\n'),
    )
    const config = new StConfig({ baseDir })
    expect(config.privateAddressAllowedRanges).toEqual(['127.0.0.0/8'])
    expect(config.ensureLoopbackRanges()).toBe(true)
    expect(config.privateAddressAllowedRanges).toEqual([...DEFAULT_PRIVATE_ADDRESS_RANGES])
    expect(config.ensureLoopbackRanges()).toBe(false)
    expect(config.privateAddressAllowedRanges).toEqual([...DEFAULT_PRIVATE_ADDRESS_RANGES])
  })

  it('getSubnetFromIp：IPv4 三段通配 / IPv6 两段通配（← _get_subnet_from_ip）', () => {
    const config = new StConfig({ baseDir })
    expect(config.getSubnetFromIp('192.168.42.17')).toBe('192.168.42.*')
    // Python: f"{parts[0]}:{parts[1]}::*" → 'fe80' + ':' + '' + '::*'
    expect(config.getSubnetFromIp('fe80::a1b2')).toBe('fe80:::*')
    expect(config.getSubnetFromIp('bad')).toBeNull()
  })

  it('checkAndUpdateWhitelistSubnet：网段变化时重建白名单（← _check_and_update_...）', async () => {
    writeConfig([
      'listen: true',
      'whitelist:',
      '  - 192.168.1.*',
      '  - 127.0.0.1',
      '  - ::1',
      '',
    ].join('\n'))
    const config = new StConfig({ baseDir, getLocalIp: fakeIp('10.20.30.5') })

    await expect(config.checkAndUpdateWhitelistSubnet()).resolves.toBe(true)
    expect(config.whitelistIps[0]).toBe('10.20.30.*')
    expect(config.whitelistIps).toContain('127.0.0.1')
    expect(config.whitelistIps).toContain('::1')
    // 旧网段前缀不同（192 != 10）→ 保留
    expect(config.whitelistIps).toContain('192.168.1.*')

    // 网段已存在 → 返回 false 且不改动
    const before = [...config.whitelistIps]
    await expect(config.checkAndUpdateWhitelistSubnet()).resolves.toBe(false)
    expect(config.whitelistIps).toEqual(before)
  })

  it('checkAndUpdateWhitelistSubnet：save 失败返回 false（不谎报已更新）', async () => {
    writeConfig(
      ['listen: true', 'whitelist:', '  - 192.168.1.*', '  - 127.0.0.1', '  - ::1', ''].join(
        '\n',
      ),
    )
    const config = new StConfig({ baseDir, getLocalIp: fakeIp('10.20.30.5') })
    config.save = (): boolean => false

    await expect(config.checkAndUpdateWhitelistSubnet()).resolves.toBe(false)
  })

  it('unified 双向同步：ip → host（IPv6 加方括号），host → ip（过滤非法/localhost）', () => {
    writeConfig('listen: true\n')
    const config = new StConfig({ baseDir })
    config.hostWhitelistHosts = ['localhost', 'extra.example.com']
    config.whitelistIps = ['192.168.1.*', 'fe80::1', '127.0.0.1']

    config.syncWhitelists('ip')
    expect(config.hostWhitelistHosts).toEqual(['localhost', '192.168.1.*', '[fe80::1]', '127.0.0.1'])

    // 反向：localhost 与非法条目被剔除
    config.hostWhitelistHosts = ['localhost', '[fe80::1]', '10.0.0.8', 'not!an!ip', '*.example.com']
    config.syncWhitelists('host')
    expect(config.whitelistIps).toEqual(['fe80::1', '10.0.0.8'])

    const saved = readConfigRoot()
    expect(saved.whitelist).toEqual(['fe80::1', '10.0.0.8'])
  })

  it('syncWhitelists：save 失败返回 false（统一白名单开关不得弹成功）', () => {
    writeConfig('listen: true\n')
    const config = new StConfig({ baseDir })
    config.save = (): boolean => false

    expect(config.syncWhitelists('ip')).toBe(false)
  })

  it('toSnapshot 输出托管字段纯数据视图', () => {
    writeConfig('listen: true\nport: 8080\n')
    const config = new StConfig({ baseDir })
    const snapshot = config.toSnapshot()
    expect(snapshot.listen).toBe(true)
    expect(snapshot.port).toBe(8080)
    expect(snapshot.requestProxy).toEqual({ enabled: false, url: '' })
    expect(snapshot.privateAddressWhitelist.allowedRanges).toEqual([
      ...DEFAULT_PRIVATE_ADDRESS_RANGES,
    ])
  })
})

describe('isValidIpOrPattern（← is_valid_ip_or_pattern）', () => {
  it('接受 IP/CIDR/通配符，拒绝 localhost 与任意字符串', () => {
    expect(isValidIpOrPattern('192.168.1.10')).toBe(true)
    expect(isValidIpOrPattern('192.168.1.*')).toBe(true)
    expect(isValidIpOrPattern('192.168.1.0/24')).toBe(true)
    expect(isValidIpOrPattern('fe80::1')).toBe(true)
    expect(isValidIpOrPattern('::1/128')).toBe(true)
    expect(isValidIpOrPattern('10.*')).toBe(true)
    expect(isValidIpOrPattern('localhost')).toBe(false)
    expect(isValidIpOrPattern('example.com')).toBe(false)
    expect(isValidIpOrPattern('')).toBe(false)
  })
})
